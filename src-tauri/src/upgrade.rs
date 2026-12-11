//! DartBin Pi 安全应用内下载与安装（借鉴 editor/src-tauri/src/commands/upgrade.rs）。
//!
//! 关键防线：
//! 1. 不信任前端传入的 url / sha256：下载前重新拉取并 ed25519 验签官网清单，
//!    只允许下载已验签清单里的 url，并使用清单里的权威 sha256 + kind。
//! 2. 流式落盘 + 实时 `update:progress` 进度 + 最多 3 次自动重试 + sha256 严格校验。
//! 3. `VerifiedInstall` 登记门禁 + `guard_installable`（符号链接/临时目录/扩展名复查），
//!    绝不盲目提权执行任意路径文件。

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Emitter;
use tokio::io::AsyncWriteExt;

use crate::update::{build_http_client, fetch_verified_manifest};

#[derive(Clone)]
struct VerifiedInstall {
    path: PathBuf,
    sha256: String,
    kind: String,
}

#[derive(Default)]
pub struct UpgradeState {
    cancel: AtomicBool,
    busy: AtomicBool,
    verified: Mutex<Option<VerifiedInstall>>,
}

#[derive(Clone, Serialize)]
struct ProgressPayload {
    downloaded: u64,
    total: u64,
    percent: f64,
    attempt: u32,
}

#[derive(Debug, Serialize)]
pub struct InstallOutcome {
    /// true 表示需要用户手动完成安装（例如 macOS 拖入应用程序 / Windows 便携版提示）。
    pub manual: bool,
    pub message: Option<String>,
}

fn emit_progress(app: &tauri::AppHandle, downloaded: u64, total: u64, attempt: u32) {
    let percent = if total > 0 {
        (downloaded as f64 / total as f64 * 100.0).min(100.0)
    } else {
        0.0
    };
    let _ = app.emit(
        "update:progress",
        ProgressPayload {
            downloaded,
            total,
            percent,
            attempt,
        },
    );
}

/// 净化落盘文件名（剥掉 `?v=` 查询串、目录与非法字符，保留扩展名以供安装器识别）。
pub(crate) fn safe_filename(raw: &str) -> String {
    let head = raw.split(['?', '#']).next().unwrap_or(raw);
    let base = head.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(|c| c == '.' || c == '_');
    if trimmed.is_empty() {
        "dartbin-pi-update.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn update_tmp_dir() -> PathBuf {
    std::env::temp_dir().join("dartbin-pi-update")
}

async fn resolve_against_verified_manifest(url: &str) -> Result<(String, String), String> {
    let client = build_http_client(15)?;
    let manifest = fetch_verified_manifest(&client).await?;
    match manifest.find_package_by_url(url) {
        Some(pkg) => {
            let sha = pkg.sha256.trim().to_string();
            if sha.is_empty() {
                return Err("更新清单缺少 sha256".into());
            }
            Ok((sha, pkg.kind.clone()))
        }
        None => Err("下载地址不在已验签的更新清单中".into()),
    }
}

async fn download_once_to_file<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_sha256: &str,
    cancel: &AtomicBool,
    attempt: u32,
    on_progress: &mut F,
) -> Result<(), String>
where
    F: FnMut(u64, u64, u32),
{
    let mut resp = client
        .get(url)
        .header("User-Agent", "DartBin-Pi")
        .send()
        .await
        .map_err(|e| format!("下载请求失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("下载服务返回错误: {}", resp.status()));
    }

    let total = resp.content_length().unwrap_or(0);
    // 单包硬上限 1.5 GB，防异常响应把磁盘撑爆
    const MAX_BYTES: u64 = 1_500 * 1024 * 1024;
    if total > MAX_BYTES {
        return Err("安装包体积异常".into());
    }

    let file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("创建临时安装包失败: {e}"))?;
    let mut writer = tokio::io::BufWriter::new(file);
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    on_progress(0, total, attempt);

    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取安装包数据失败: {e}"))?
    {
        if cancel.load(Ordering::SeqCst) {
            drop(writer);
            let _ = tokio::fs::remove_file(dest).await;
            return Err("已取消下载".into());
        }
        hasher.update(&chunk);
        writer
            .write_all(&chunk)
            .await
            .map_err(|e| format!("写入安装包失败: {e}"))?;
        downloaded += chunk.len() as u64;
        if downloaded > MAX_BYTES {
            drop(writer);
            let _ = tokio::fs::remove_file(dest).await;
            return Err("安装包体积异常".into());
        }
        if last_emit.elapsed() >= Duration::from_millis(150) {
            on_progress(downloaded, total, attempt);
            last_emit = Instant::now();
        }
    }

    writer
        .flush()
        .await
        .map_err(|e| format!("刷新安装包文件失败: {e}"))?;
    drop(writer);

    let got = format!("{:x}", hasher.finalize());
    if !expected_sha256.trim().is_empty() && !got.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = tokio::fs::remove_file(dest).await;
        return Err("安装包校验失败（sha256 不匹配）".into());
    }

    on_progress(downloaded.max(total), total.max(downloaded), attempt);
    Ok(())
}

pub(crate) async fn download_with_retries<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    expected_sha256: &str,
    cancel: &AtomicBool,
    attempts: u32,
    mut on_progress: F,
) -> Result<(), String>
where
    F: FnMut(u64, u64, u32),
{
    let attempts = attempts.max(1);
    let mut last_error = "下载失败".to_string();
    for attempt in 1..=attempts {
        if cancel.load(Ordering::SeqCst) {
            let _ = tokio::fs::remove_file(dest).await;
            return Err("已取消下载".into());
        }
        match download_once_to_file(
            client,
            url,
            dest,
            expected_sha256,
            cancel,
            attempt,
            &mut on_progress,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(err) => {
                if err == "已取消下载" {
                    let _ = tokio::fs::remove_file(dest).await;
                    return Err(err);
                }
                last_error = err;
                if attempt < attempts {
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
            }
        }
    }
    let _ = tokio::fs::remove_file(dest).await;
    Err(last_error)
}

#[tauri::command]
pub async fn download_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpgradeState>,
    url: String,
    sha256: String,
    filename: String,
) -> Result<String, String> {
    if state.busy.swap(true, Ordering::SeqCst) {
        return Err("已有正在进行的下载".into());
    }
    state.cancel.store(false, Ordering::SeqCst);

    // 丢弃前端传入的 sha256，强制回查已验签清单获取权威值
    let _frontend_sha = sha256;
    let (verified_sha, kind) = match resolve_against_verified_manifest(&url).await {
        Ok(v) => v,
        Err(e) => {
            state.busy.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };

    let dir = update_tmp_dir();
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        state.busy.store(false, Ordering::SeqCst);
        return Err(format!("创建临时目录失败: {e}"));
    }
    let dest = dir.join(safe_filename(&filename));
    let client = match build_http_client(600) {
        Ok(c) => c,
        Err(e) => {
            state.busy.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };

    let res = download_with_retries(
        &client,
        &url,
        &dest,
        &verified_sha,
        &state.cancel,
        3,
        |downloaded, total, attempt| emit_progress(&app, downloaded, total, attempt),
    )
    .await;

    state.busy.store(false, Ordering::SeqCst);

    match res {
        Ok(()) => {
            let real = std::fs::canonicalize(&dest)
                .map_err(|e| format!("安装包已下载但路径解析失败: {e}"))?;
            *state.verified.lock().unwrap_or_else(|e| e.into_inner()) = Some(VerifiedInstall {
                path: real,
                sha256: verified_sha,
                kind,
            });
            Ok(dest.to_string_lossy().to_string())
        }
        Err(err) => Err(err),
    }
}

#[tauri::command]
pub fn cancel_update_download(state: tauri::State<'_, UpgradeState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[cfg(target_os = "windows")]
fn exit_later(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(700));
        app.exit(0);
    });
}

#[cfg(target_os = "windows")]
fn shell_execute_runas(file: &std::ffi::OsStr, params: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide(std::ffi::OsStr::new("runas"));
    let file_w = wide(file);
    let params_w = wide(std::ffi::OsStr::new(params));

    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file_w.as_ptr(),
            params_w.as_ptr(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        ) as isize
    };
    if code <= 32 {
        let hint = if code == 5 {
            "（可能取消了管理员授权）"
        } else {
            ""
        };
        return Err(format!(
            "需要管理员权限完成安装，提权启动失败（代码 {code}）{hint}"
        ));
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn schedule_relaunch() {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(_) => return,
    };
    let script = std::env::temp_dir().join("dartbin-pi-relaunch.cmd");
    let content = format!(
        "@echo off\r\nping -n 26 127.0.0.1 >nul\r\nstart \"\" \"{}\"\r\n",
        exe.display()
    );
    if std::fs::write(&script, content).is_err() {
        return;
    }
    let _ = std::process::Command::new("cmd")
        .arg("/C")
        .arg(&script)
        .creation_flags(CREATE_NO_WINDOW)
        .spawn();
}

pub(crate) fn guard_installable(pkg: &Path, kind: &str) -> Result<(), String> {
    let meta =
        std::fs::symlink_metadata(pkg).map_err(|_| "安装包不存在，请重新下载".to_string())?;
    if meta.file_type().is_symlink() {
        return Err("安装包无效（检测到符号链接）".into());
    }

    let real = std::fs::canonicalize(pkg).map_err(|_| "安装包不存在，请重新下载".to_string())?;
    let dir = update_tmp_dir();
    let real_dir =
        std::fs::canonicalize(&dir).map_err(|_| "升级临时目录不可用，请重新下载".to_string())?;
    if real.parent() != Some(real_dir.as_path()) {
        return Err("安装包不在升级临时目录中，请重新下载".into());
    }

    let ext = real
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let ok = match kind {
        "msi" => ext == "msi",
        "nsis" | "exe" => ext == "exe",
        "dmg" => ext == "dmg",
        _ => false,
    };
    if !ok {
        return Err("安装包类型与文件扩展名不符".into());
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn native_installer_path(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    for prefix in [r"\\?\UNC\", r"\\?\unc\", r"//?/UNC/", r"//?/unc/"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return PathBuf::from(format!(r"\\{rest}"));
        }
    }
    for prefix in [r"\\?\", r"//?/"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            return PathBuf::from(rest);
        }
    }
    p.to_path_buf()
}

fn path_key(p: &Path) -> String {
    let mut s = p.to_string_lossy().replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    s.to_lowercase()
}

fn verified_target(
    registry: Option<&VerifiedInstall>,
    pkg: &Path,
) -> Result<(PathBuf, VerifiedInstall), String> {
    let reg = registry
        .cloned()
        .ok_or_else(|| "没有已验证的下载记录，请重新下载".to_string())?;
    let real = std::fs::canonicalize(pkg).map_err(|_| "安装包不存在，请重新下载".to_string())?;
    if path_key(&real) != path_key(&reg.path) {
        return Err("安装包与已验证的下载记录不一致，请重新下载".into());
    }
    Ok((real, reg))
}

#[tauri::command]
pub fn install_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, UpgradeState>,
    path: String,
    kind: String,
) -> Result<InstallOutcome, String> {
    let _frontend_kind = kind;
    let pkg = PathBuf::from(&path);
    let (real, verified) = {
        let reg = state.verified.lock().unwrap_or_else(|e| e.into_inner());
        verified_target(reg.as_ref(), &pkg)?
    };
    let kind = verified.kind.clone();
    guard_installable(&real, &kind)?;
    crate::logging::desktop_log(
        &app,
        &format!(
            "install_update verified file={} kind={} sha256={}",
            real.display(),
            kind,
            verified.sha256
        ),
    );

    #[cfg(target_os = "windows")]
    {
        if crate::is_portable_mode() {
            return Ok(InstallOutcome {
                manual: true,
                message: Some(
                    "检测到当前运行的是便携版。请前往官网下载最新的便携版压缩包解压覆盖。"
                        .into(),
                ),
            });
        }
        let installer = native_installer_path(&real);
        let needs_scheduled_relaunch = if kind == "msi" {
            let log_path = update_tmp_dir().join("msiexec.log");
            let params = format!(
                "/i \"{}\" /quiet /norestart REBOOT=ReallySuppress /L*v \"{}\"",
                installer.display(),
                log_path.display()
            );
            shell_execute_runas(std::ffi::OsStr::new("msiexec.exe"), &params)?;
            true
        } else {
            shell_execute_runas(installer.as_os_str(), "/S /R")?;
            false
        };
        if needs_scheduled_relaunch {
            schedule_relaunch();
        }
        exit_later(app);
        return Ok(InstallOutcome {
            manual: false,
            message: Some(if needs_scheduled_relaunch {
                "安装程序已启动，请允许管理员授权；应用即将退出，安装完成后会自动重启（约 25 秒）"
                    .into()
            } else {
                "安装程序已启动，请允许管理员授权；应用即将退出，安装完成后会自动重启".into()
            }),
        });
    }

    #[cfg(target_os = "macos")]
    {
        let _ = app;
        std::process::Command::new("open")
            .arg(&real)
            .spawn()
            .map_err(|e| format!("打开安装包失败: {e}"))?;
        return Ok(InstallOutcome {
            manual: true,
            message: Some("已打开安装包，请将 DartBin Pi 拖入「应用程序」完成覆盖更新".into()),
        });
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let _ = (app, real, kind);
        Err("当前平台暂不支持应用内安装".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn serve_bytes_once(body: Vec<u8>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(&body).await;
                let _ = sock.flush().await;
            }
        });
        (format!("http://{addr}/pkg.dmg"), handle)
    }

    fn sha256_hex(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        format!("{:x}", h.finalize())
    }

    #[test]
    fn safe_filename_strips_query_and_dirs() {
        assert_eq!(
            safe_filename("windows-x64-setup.exe?v=0.1.0"),
            "windows-x64-setup.exe"
        );
        assert_eq!(
            safe_filename("https://dartbin.online/dartbin-pi/download/macos-arm64.dmg?v=1"),
            "macos-arm64.dmg"
        );
        assert_eq!(
            safe_filename(r"C:\Temp\evil\setup.exe"),
            "setup.exe"
        );
    }

    #[test]
    fn verified_target_blocks_unregistered_or_swapped_files() {
        let dir = update_tmp_dir();
        let _ = std::fs::create_dir_all(&dir);
        let legit = dir.join(format!("test-legit-{}.dmg", std::process::id()));
        let swapped = dir.join(format!("test-swapped-{}.dmg", std::process::id()));
        std::fs::write(&legit, b"legit").unwrap();
        std::fs::write(&swapped, b"evil").unwrap();

        // No registration -> reject
        assert!(verified_target(None, &legit).is_err());

        // Registered legit -> accepts legit, rejects swapped
        let reg = VerifiedInstall {
            path: std::fs::canonicalize(&legit).unwrap(),
            sha256: "abc".into(),
            kind: "dmg".into(),
        };
        assert!(verified_target(Some(&reg), &legit).is_ok());
        assert!(verified_target(Some(&reg), &swapped).is_err());
        assert!(guard_installable(&legit, "dmg").is_ok());
        assert!(guard_installable(&legit, "exe").is_err());

        let _ = std::fs::remove_file(&legit);
        let _ = std::fs::remove_file(&swapped);
    }

    #[tokio::test]
    async fn download_verifies_sha256_and_deletes_on_mismatch() {
        let body = vec![42u8; 8192];
        let expected = sha256_hex(&body);
        let dest = update_tmp_dir().join(format!("dl-ok-{}.dmg", std::process::id()));
        let _ = std::fs::create_dir_all(update_tmp_dir());
        let client = build_http_client(10).unwrap();

        let (url, server) = serve_bytes_once(body.clone()).await;
        let mut seen_progress = false;
        download_with_retries(
            &client,
            &url,
            &dest,
            &expected,
            &AtomicBool::new(false),
            1,
            |d, _, _| {
                if d > 0 {
                    seen_progress = true;
                }
            },
        )
        .await
        .expect("download should succeed");
        server.await.ok();
        assert!(seen_progress);
        assert_eq!(std::fs::read(&dest).unwrap(), body);
        let _ = std::fs::remove_file(&dest);

        // Wrong sha256 must fail and remove the corrupted file
        let (url2, server2) = serve_bytes_once(body).await;
        let err = download_with_retries(
            &client,
            &url2,
            &dest,
            "0000000000000000000000000000000000000000000000000000000000000000",
            &AtomicBool::new(false),
            1,
            |_, _, _| {},
        )
        .await
        .expect_err("sha256 mismatch must fail");
        server2.await.ok();
        assert!(err.contains("sha256"));
        assert!(!dest.exists(), "corrupted download must be removed");
    }

    #[tokio::test]
    async fn download_respects_cancel_flag() {
        let dest = update_tmp_dir().join(format!("dl-cancel-{}.dmg", std::process::id()));
        let client = build_http_client(10).unwrap();
        let cancel = AtomicBool::new(true);
        let err = download_with_retries(
            &client,
            "http://127.0.0.1:1/never",
            &dest,
            "",
            &cancel,
            3,
            |_, _, _| {},
        )
        .await
        .expect_err("pre-cancelled download must abort");
        assert_eq!(err, "已取消下载");
        assert!(!dest.exists());
    }
}
