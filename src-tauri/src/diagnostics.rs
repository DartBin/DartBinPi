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

struct DiagnosticsRenderData<'a> {
    heading: &'a str,
    subtitle: &'a str,
    version: &'a str,
    identifier: &'a str,
    is_dev: bool,
    platform: String,
    log_dir: String,
    error_detail: &'a str,
    commands: &'a str,
    server_tail: &'a str,
    is_node_issue: bool,
}

fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn render_diagnostics_html(data: &DiagnosticsRenderData<'_>) -> String {
    let dev_pill = if data.is_dev {
        r#"<span class="dev-pill">DEV 隔离环境</span>"#
    } else {
        ""
    };
    let server_section = if data.server_tail.is_empty() {
        String::new()
    } else {
        format!(
            r#"<div class="sec-title">server.log 最近输出</div><pre>{}</pre>"#,
            escape_html(data.server_tail)
        )
    };
    let download_btn = if data.is_node_issue {
        r#"<a class="btn primary" href="https://dartbin.invalid/diag/download-node">下载 Node.js 22.19+</a>"#
    } else {
        ""
    };
    let retry_class = if data.is_node_issue {
        "btn"
    } else {
        "btn primary"
    };

    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>DartBin Pi — 启动诊断</title>
<style>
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
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", system-ui, sans-serif;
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
</style>
</head>
<body>
  <div class="card">
    <div class="top">
      <div class="brand">
        <span>DartBin Pi v{version} · 启动诊断</span>
        {dev_pill}
      </div>
      <span class="mono" style="font-size:11.5px;color:var(--muted)">{identifier} · {platform}</span>
    </div>
    <h1>{heading}</h1>
    <p class="sub">{subtitle}</p>
    <div class="err-box">{error_detail}</div>
    <div class="grid">
      <div class="lbl">日志目录</div>
      <div class="mono">{log_dir}</div>
      <div class="lbl">快速排障命令</div>
      <div><pre>{commands}</pre></div>
    </div>
    {server_section}
    <div class="actions">
      {download_btn}
      <a class="{retry_class}" href="https://dartbin.invalid/diag/retry">重试启动</a>
      <a class="btn" href="https://dartbin.invalid/diag/open-logs">打开日志目录</a>
      <a class="btn" id="copy-btn" href="https://dartbin.invalid/diag/copy">复制诊断报告</a>
      <a class="btn right" href="https://dartbin.invalid/diag/quit">退出</a>
    </div>
  </div>
  <script>
    window.__onDiagCopied = function() {{
      var el = document.getElementById("copy-btn");
      if (el) {{ el.textContent = "已复制诊断报告 ✓"; setTimeout(function() {{ el.textContent = "复制诊断报告"; }}, 2200); }}
    }};
  </script>
</body>
</html>"#,
        version = escape_html(data.version),
        dev_pill = dev_pill,
        identifier = escape_html(data.identifier),
        platform = escape_html(&data.platform),
        heading = escape_html(data.heading),
        subtitle = escape_html(data.subtitle),
        error_detail = escape_html(data.error_detail),
        log_dir = escape_html(&data.log_dir),
        commands = escape_html(data.commands),
        server_section = server_section,
        download_btn = download_btn,
        retry_class = retry_class,
    )
}

fn same_local_html_url(url: &Url, expected_path: &Path) -> bool {
    if url.scheme() != "file" {
        return false;
    }
    let Ok(got) = url.to_file_path() else {
        return false;
    };
    let a = dunce::simplified(&got).to_string_lossy().replace('\\', "/");
    let b = dunce::simplified(expected_path)
        .to_string_lossy()
        .replace('\\', "/");
    if cfg!(windows) {
        a.eq_ignore_ascii_case(&b)
    } else {
        a == b
    }
}

fn allow_diagnostics_navigation(url: &Url, expected_path: &Path, is_macos: bool) -> bool {
    same_local_html_url(url, expected_path) || (is_macos && url.as_str() == "about:blank")
}

#[cfg(target_os = "macos")]
fn load_macos_diagnostics_html(window: &tauri::WebviewWindow, html: String) {
    // On macOS, WKWebView's sandboxed WebContent process may deny `file://`
    // loads issued via `[WKWebView loadRequest:]`. Use Apple's native
    // `loadHTMLString:baseURL:` API so the self-contained diagnostics page
    // renders reliably offline while still keeping `diagnostics.html` on disk.
    let _ = window.with_webview(move |webview| unsafe {
        use objc2::{msg_send, runtime::AnyObject};
        use objc2_foundation::NSString;

        let wk = webview.inner().cast::<AnyObject>();
        if wk.is_null() {
            return;
        }
        let ns_html = NSString::from_str(&html);
        let nil_url: *const AnyObject = std::ptr::null();
        let _: *mut AnyObject = msg_send![wk, loadHTMLString: &*ns_html, baseURL: nil_url];
    });
}

/// Renders an offline-capable visual diagnostics window when the embedded Node.js
/// runtime cannot start (missing/outdated Node.js, port conflict, or server crash),
/// with 1-click Retry, Open Log Folder, Copy Full Report, and Quit actions.
///
/// Writes a static self-contained HTML file instead of relying on
/// `about:blank` + `initialization_script`, because WebView2 on Windows does
/// not reliably execute `AddScriptToExecuteOnDocumentCreated` on `about:blank`
/// (which left users staring at a blank white diagnostics window in v0.1.2).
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

    let html = render_diagnostics_html(&DiagnosticsRenderData {
        heading,
        subtitle: &subtitle,
        version: env!("CARGO_PKG_VERSION"),
        identifier: &identifier,
        is_dev,
        platform: format!("{} · {}", env::consts::OS, env::consts::ARCH),
        log_dir: log_dir.to_string_lossy().to_string(),
        error_detail,
        commands,
        server_tail: &server_tail,
        is_node_issue,
    });

    let diag_html_path = dunce::simplified(&log_dir).join("diagnostics.html");
    #[cfg(target_os = "macos")]
    let diag_url = {
        let _ = fs::write(&diag_html_path, html.as_bytes());
        Url::parse("about:blank").expect("valid about:blank URL")
    };
    #[cfg(not(target_os = "macos"))]
    let diag_url = {
        if fs::write(&diag_html_path, html.as_bytes()).is_err() {
            fallback_dialog(app, error_detail, log_dir);
            return;
        }
        match Url::from_file_path(&diag_html_path) {
            Ok(u) => u,
            Err(_) => {
                fallback_dialog(app, error_detail, log_dir);
                return;
            }
        }
    };

    let nav_app = app.clone();
    let nav_log_dir = log_dir.clone();
    let nav_diag_path = diag_html_path;
    let nav_report = report_text;

    let built = WebviewWindowBuilder::new(
        app,
        DIAGNOSTICS_WINDOW_LABEL,
        WebviewUrl::External(diag_url),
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
    .on_navigation(move |url| {
        if allow_diagnostics_navigation(url, &nav_diag_path, cfg!(target_os = "macos")) {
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

    match built {
        Ok(window) => {
            #[cfg(target_os = "macos")]
            load_macos_diagnostics_html(&window, html);
            #[cfg(not(target_os = "macos"))]
            let _ = window;
        }
        Err(_) => {
            fallback_dialog(app, error_detail, log_dir);
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_static_diagnostics_html_with_escaped_content_and_actions() {
        let html = render_diagnostics_html(&DiagnosticsRenderData {
            heading: "未检测到 Node.js 运行环境（需 v22.19+）",
            subtitle: "请安装 Node.js",
            version: "0.1.2",
            identifier: "com.dartbin.pi",
            is_dev: false,
            platform: "windows · x86_64".into(),
            log_dir: r"C:\Users\demo\logs".into(),
            error_detail: "<script>alert('x')</script> & error",
            commands: "node -v",
            server_tail: "boom <tag>",
            is_node_issue: true,
        });
        assert!(html.contains("<!doctype html>"));
        assert!(html.contains("未检测到 Node.js 运行环境"));
        assert!(html.contains("&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; error"));
        assert!(html.contains("boom &lt;tag&gt;"));
        assert!(html.contains("https://dartbin.invalid/diag/download-node"));
        assert!(html.contains("https://dartbin.invalid/diag/retry"));
        assert!(html.contains("https://dartbin.invalid/diag/open-logs"));
        assert!(html.contains("https://dartbin.invalid/diag/copy"));
        assert!(html.contains("https://dartbin.invalid/diag/quit"));
        assert!(!html.contains("initialization_script"));
    }

    #[test]
    fn same_local_html_url_matches_only_expected_diagnostics_file() {
        let tmp = env::temp_dir().join("dartbin-diag-url-test.html");
        let url = Url::from_file_path(&tmp).expect("file url");
        assert!(same_local_html_url(&url, &tmp));
        let other = env::temp_dir().join("other.html");
        assert!(!same_local_html_url(&url, &other));
        let web = Url::parse("https://example.com/").unwrap();
        assert!(!same_local_html_url(&web, &tmp));
    }

    #[test]
    fn allow_diagnostics_navigation_permits_about_blank_only_on_macos() {
        let tmp = env::temp_dir().join("dartbin-diag-nav-test.html");
        let blank = Url::parse("about:blank").unwrap();
        let file = Url::from_file_path(&tmp).unwrap();
        let external = Url::parse("https://example.com/").unwrap();
        assert!(allow_diagnostics_navigation(&blank, &tmp, true));
        assert!(!allow_diagnostics_navigation(&blank, &tmp, false));
        assert!(allow_diagnostics_navigation(&file, &tmp, false));
        assert!(allow_diagnostics_navigation(&file, &tmp, true));
        assert!(!allow_diagnostics_navigation(&external, &tmp, true));
    }
}
