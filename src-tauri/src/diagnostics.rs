use std::{
    borrow::Cow,
    env,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    process::Command,
};

use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder};

use crate::logging::desktop_log;

pub const DIAGNOSTICS_WINDOW_LABEL: &str = "diagnostics";

pub enum DiagnosticsKind {
    NodeMissing,
    NodeTooOld { path: PathBuf, version: String },
    ServerFailure,
}

fn read_tail_utf8(path: &Path, max_bytes: u64) -> String {
    let Ok(mut file) = fs::File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if file
        .seek(SeekFrom::Start(len.saturating_sub(max_bytes)))
        .is_err()
    {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = file.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).trim().to_string()
}

fn troubleshooting_commands() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "node -v\r\nnetstat -ano | findstr :38471\r\nnetstat -ano | findstr :30141"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "node -v\nlsof -nP -iTCP:38471 -sTCP:LISTEN\nlsof -nP -iTCP:30141 -sTCP:LISTEN"
    }
}

fn relaunch_current_app(app: &AppHandle) {
    #[cfg(feature = "custom-protocol")]
    if crate::shell::restart::request(app).is_ok() {
        return;
    }
    if let Ok(exe) = env::current_exe() {
        let args: Vec<std::ffi::OsString> = env::args_os().skip(1).collect();
        let _ = Command::new(exe).args(args).spawn();
    }
    app.exit(0);
}

/// Renders an offline-capable visual diagnostics window when the embedded Node.js
/// runtime cannot start (missing/outdated Node.js, port conflict, or server crash),
/// with 1-click Retry, Open Log Folder, Copy Full Report, and Quit actions.
pub fn show_startup_diagnostics(app: &AppHandle, kind: DiagnosticsKind, error_detail: &str) {
    desktop_log(app, &format!("startup failed: {error_detail}"));
    if crate::shell::launched_at_login() {
        app.exit(1);
        return;
    }

    let is_node_issue = matches!(
        kind,
        DiagnosticsKind::NodeMissing | DiagnosticsKind::NodeTooOld { .. }
    );
    let (heading, subtitle): (&str, Cow<'static, str>) = match &kind {
        DiagnosticsKind::NodeMissing => (
            "未检测到 Node.js 运行环境（需 v22.19+）",
            Cow::Borrowed("DartBin Pi 复用本机 Node.js 驱动本地 Agent 服务，不重复打包近百 MB 的运行时。"),
        ),
        DiagnosticsKind::NodeTooOld { path, version } => (
            "本机 Node.js 版本过低（需 v22.19+）",
            Cow::Owned(format!(
                "当前检测到 {}（位于 {}），请升级至 Node.js 22.19 或更高版本后点击「重试启动」。",
                version,
                path.display()
            )),
        ),
        DiagnosticsKind::ServerFailure => (
            "DartBin Pi 本地后台服务未能正常就绪",
            Cow::Borrowed("常见原因为本地端口被僵尸进程占用、磁盘空间不足或本机环境变量冲突。可直接查看下方日志尾部或一键打开日志目录。"),
        ),
    };

    let identifier = app.config().identifier.clone();
    let is_dev = identifier.ends_with(".dev") || cfg!(not(feature = "custom-protocol"));
    let log_dir = app
        .path()
        .app_log_dir()
        .unwrap_or_else(|_| env::temp_dir().join("dartbin-pi-logs"));
    let _ = fs::create_dir_all(&log_dir);
    let server_log_path = log_dir.join("server.log");
    let desktop_log_path = log_dir.join("desktop.log");

    let server_tail = read_tail_utf8(&server_log_path, 2400);
    let desktop_tail = read_tail_utf8(&desktop_log_path, 1200);
    let commands = troubleshooting_commands();

    let report_text = format!(
        "=== DartBin Pi Startup Diagnostics ===\n\
Version: v{}\n\
Bundle ID: {}{}\n\
Platform: {} ({})\n\
Log Directory: {}\n\n\
--- Error Summary ---\n{}\n\n\
--- Suggested Commands ---\n{}\n\n\
--- server.log (tail) ---\n{}\n\n\
--- desktop.log (tail) ---\n{}\n",
        env!("CARGO_PKG_VERSION"),
        identifier,
        if is_dev { " [DEV ISOLATED]" } else { "" },
        env::consts::OS,
        env::consts::ARCH,
        log_dir.display(),
        error_detail,
        commands,
        if server_tail.is_empty() {
            "(empty)"
        } else {
            &server_tail
        },
        if desktop_tail.is_empty() {
            "(empty)"
        } else {
            &desktop_tail
        },
    );

    let payload = serde_json::json!({
        "heading": heading,
        "subtitle": subtitle,
        "version": env!("CARGO_PKG_VERSION"),
        "identifier": identifier,
        "isDev": is_dev,
        "platform": format!("{} · {}", env::consts::OS, env::consts::ARCH),
        "logDir": log_dir.to_string_lossy(),
        "errorDetail": error_detail,
        "commands": commands,
        "serverTail": server_tail,
        "isNodeIssue": is_node_issue,
    });
    let safe_payload = serde_json::to_string(&payload)
        .unwrap_or_else(|_| "{}".to_string())
        .replace('<', "\\u003c");

    let init_script = format!(
        r#"(function() {{
  const DATA = {safe_payload};
  function render() {{
    if (!document.body) {{ requestAnimationFrame(render); return; }}
    document.title = "DartBin Pi — 启动诊断";
    const esc = (s) => String(s || "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    document.head.innerHTML = `<meta charset="utf-8"><style>
      :root {{
        color-scheme: light dark;
        --bg: #f6f8fb; --card: #ffffff; --border: #e2e8f0; --text: #0f172a;
        --muted: #64748b; --code-bg: #f1f5f9; --accent: #2563eb; --accent-fg: #ffffff;
        --danger-bg: #fef2f2; --danger-bd: #fecaca; --danger-fg: #b91c1c;
        --dev-bg: #fef3c7; --dev-fg: #b45309;
      }}
      @media (prefers-color-scheme: dark) {{
        :root {{
          --bg: #0b1120; --card: #111827; --border: #1f2937; --text: #f1f5f9;
          --muted: #94a3b8; --code-bg: #0f172a; --accent: #3b82f6; --accent-fg: #ffffff;
          --danger-bg: rgba(239,68,68,0.12); --danger-bd: rgba(239,68,68,0.32); --danger-fg: #fca5a5;
          --dev-bg: rgba(245,158,11,0.18); --dev-fg: #fbbf24;
        }}
      }}
      * {{ box-sizing: border-box; }}
      body {{
        margin: 0; padding: 26px 28px; background: var(--bg); color: var(--text);
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
        line-height: 1.5;
      }}
      .card {{
        max-width: 820px; margin: 0 auto; background: var(--card);
        border: 1px solid var(--border); border-radius: 16px; padding: 22px 24px;
        box-shadow: 0 12px 32px rgba(15,23,42,0.08);
      }}
      .top {{ display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }}
      .brand {{ display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--muted); font-weight: 600; }}
      .dev-pill {{ padding: 2px 7px; border-radius: 6px; background: var(--dev-bg); color: var(--dev-fg); font-size: 11px; font-weight: 700; }}
      h1 {{ font-size: 19px; margin: 12px 0 6px; letter-spacing: -0.01em; }}
      .sub {{ font-size: 13.5px; color: var(--muted); margin: 0 0 16px; }}
      .err-box {{
        padding: 11px 14px; border-radius: 10px; background: var(--danger-bg);
        border: 1px solid var(--danger-bd); color: var(--danger-fg);
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 12px; white-space: pre-wrap; word-break: break-word; margin-bottom: 14px;
      }}
      .grid {{ display: grid; grid-template-columns: 110px 1fr; gap: 7px 12px; font-size: 12.5px; margin-bottom: 14px; }}
      .lbl {{ color: var(--muted); font-weight: 500; }}
      .mono {{ font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; }}
      .sec-title {{ font-size: 12px; font-weight: 600; color: var(--muted); margin: 12px 0 6px; }}
      pre {{
        margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--code-bg);
        border: 1px solid var(--border); font-size: 11.5px; max-height: 150px; overflow: auto;
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word;
      }}
      .actions {{ display: flex; align-items: center; gap: 9px; flex-wrap: wrap; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--border); }}
      a.btn {{
        display: inline-flex; align-items: center; justify-content: center; height: 34px; padding: 0 14px;
        border-radius: 9px; border: 1px solid var(--border); background: var(--card); color: var(--text);
        font-size: 13px; font-weight: 500; text-decoration: none; cursor: pointer;
      }}
      a.btn:hover {{ background: var(--code-bg); }}
      a.btn.primary {{ background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }}
      a.btn.right {{ margin-left: auto; color: var(--muted); }}
    </style>`;
    document.body.innerHTML = `<div class="card">
      <div class="top">
        <div class="brand">
          <span>DartBin Pi v${{esc(DATA.version)}} · 启动诊断</span>
          ${{DATA.isDev ? '<span class="dev-pill">DEV 隔离环境</span>' : ''}}
        </div>
        <span class="mono" style="font-size:11.5px;color:var(--muted)">${{esc(DATA.identifier)}} · ${{esc(DATA.platform)}}</span>
      </div>
      <h1>${{esc(DATA.heading)}}</h1>
      <p class="sub">${{esc(DATA.subtitle)}}</p>
      <div class="err-box">${{esc(DATA.errorDetail)}}</div>
      <div class="grid">
        <div class="lbl">日志目录</div>
        <div class="mono">${{esc(DATA.logDir)}}</div>
        <div class="lbl">快速排障命令</div>
        <div><pre>${{esc(DATA.commands)}}</pre></div>
      </div>
      ${{DATA.serverTail ? '<div class="sec-title">server.log 最近输出</div><pre>' + esc(DATA.serverTail) + '</pre>' : ''}}
      <div class="actions">
        ${{DATA.isNodeIssue ? '<a class="btn primary" href="https://dartbin.invalid/diag/download-node">下载 Node.js 22.19+</a>' : ''}}
        <a class="btn ${{DATA.isNodeIssue ? '' : 'primary'}}" href="https://dartbin.invalid/diag/retry">重试启动</a>
        <a class="btn" href="https://dartbin.invalid/diag/open-logs">打开日志目录</a>
        <a class="btn" id="copy-btn" href="https://dartbin.invalid/diag/copy">复制诊断报告</a>
        <a class="btn right" href="https://dartbin.invalid/diag/quit">退出</a>
      </div>
    </div>`;
    window.__onDiagCopied = function() {{
      const el = document.getElementById("copy-btn");
      if (el) {{ el.textContent = "已复制诊断报告 ✓"; setTimeout(() => {{ el.textContent = "复制诊断报告"; }}, 2200); }}
    }};
  }}
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", render);
  else render();
}})();"#
    );

    let blank_url: Url = match "about:blank".parse() {
        Ok(u) => u,
        Err(_) => {
            fallback_dialog(app, error_detail, log_dir);
            return;
        }
    };

    let nav_app = app.clone();
    let nav_log_dir = log_dir.clone();
    let nav_report = report_text;

    let built = WebviewWindowBuilder::new(
        app,
        DIAGNOSTICS_WINDOW_LABEL,
        WebviewUrl::External(blank_url),
    )
    .title(if is_dev {
        "DartBin Pi [Dev] — 启动诊断"
    } else {
        "DartBin Pi — 启动诊断"
    })
    .inner_size(880.0, 620.0)
    .min_inner_size(640.0, 480.0)
    .center()
    .resizable(true)
    .visible(true)
    .initialization_script(&init_script)
    .on_navigation(move |url| {
        if url.as_str() == "about:blank" {
            return true;
        }
        if url.host_str() == Some("dartbin.invalid") {
            match url.path() {
                "/diag/open-logs" => {
                    let _ = fs::create_dir_all(&nav_log_dir);
                    let _ = crate::open_path_with_default_app(&nav_log_dir);
                }
                "/diag/copy" => {
                    use tauri_plugin_clipboard_manager::ClipboardExt;
                    let _ = nav_app.clipboard().write_text(nav_report.clone());
                    if let Some(win) = nav_app.get_webview_window(DIAGNOSTICS_WINDOW_LABEL) {
                        let _ = win.eval("window.__onDiagCopied && window.__onDiagCopied()");
                    }
                }
                "/diag/download-node" => {
                    if let Ok(dl) = Url::parse("https://nodejs.org/en/download") {
                        crate::shell::open_external(&dl);
                    }
                }
                "/diag/retry" => {
                    relaunch_current_app(&nav_app);
                }
                "/diag/quit" => {
                    nav_app.exit(1);
                }
                _ => {}
            }
            return false;
        }
        false
    })
    .build();

    if built.is_err() {
        fallback_dialog(app, error_detail, log_dir);
    }
}

fn fallback_dialog(app: &AppHandle, error_detail: &str, log_dir: PathBuf) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let handle = app.clone();
    app.dialog()
        .message(format!(
            "DartBin Pi 本地后台服务未能启动：\n\n{error_detail}\n\n日志目录：{}",
            log_dir.display()
        ))
        .title("DartBin Pi — 启动诊断")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "打开日志目录".into(),
            "退出".into(),
        ))
        .show(move |open_logs| {
            if open_logs {
                let _ = crate::open_path_with_default_app(&log_dir);
            }
            handle.exit(1);
        });
}
