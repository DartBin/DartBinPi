use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Url};

use crate::logging::desktop_log;

pub const DEEP_LINK_SCHEME: &str = "dartbin-pi";
pub const DEEP_LINK_EVENT: &str = "dartbin:deep-link";

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DeepLinkTarget {
    pub cwd: Option<String>,
    pub session: Option<String>,
    pub raw: String,
}

#[derive(Default)]
pub struct PendingDeepLink(pub Mutex<Option<DeepLinkTarget>>);

fn clean_opt(value: Option<String>) -> Option<String> {
    value.and_then(|s| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Parses `dartbin-pi://` deep links from terminal commands or OS URI handlers:
/// - `dartbin-pi://open?workspace=/path/to/repo&session=<id>`
/// - `dartbin-pi://open?cwd=/path/to/repo`
/// - `dartbin-pi://session/<id>`
pub fn parse_deep_link(raw: &str) -> Option<DeepLinkTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    if !parsed.scheme().eq_ignore_ascii_case(DEEP_LINK_SCHEME) {
        return None;
    }

    let mut cwd: Option<String> = None;
    let mut session: Option<String> = None;

    for (key, value) in parsed.query_pairs() {
        let k = key.trim();
        if cwd.is_none()
            && (k.eq_ignore_ascii_case("cwd")
                || k.eq_ignore_ascii_case("workspace")
                || k.eq_ignore_ascii_case("path"))
        {
            cwd = clean_opt(Some(value.into_owned()));
        } else if session.is_none()
            && (k.eq_ignore_ascii_case("session")
                || k.eq_ignore_ascii_case("sessionId")
                || k.eq_ignore_ascii_case("id"))
        {
            session = clean_opt(Some(value.into_owned()));
        }
    }

    let host = parsed.host_str().unwrap_or("");
    if session.is_none()
        && (host.eq_ignore_ascii_case("session")
            || (host.eq_ignore_ascii_case("open") && cwd.is_none()))
    {
        if let Some(seg) = parsed
            .path_segments()
            .and_then(|mut segments| segments.find(|s| !s.trim().is_empty()))
        {
            session = clean_opt(Some(percent_decode(seg)));
        }
    }

    Some(DeepLinkTarget {
        cwd,
        session,
        raw: trimmed.to_string(),
    })
}

pub fn extract_deep_link_from_args<I, S>(args: I) -> Option<DeepLinkTarget>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    for arg in args {
        if let Some(target) = parse_deep_link(arg.as_ref()) {
            return Some(target);
        }
    }
    None
}

/// Appends initial deep-link query params (`?session=...` / `?cwd=...`) directly
/// onto the startup WebView URL so cold launches land on the target workspace immediately.
pub fn apply_deep_link_to_startup_url(base_url: &Url, target: &DeepLinkTarget) -> Url {
    let mut url = base_url.clone();
    let has_session = target
        .session
        .as_deref()
        .is_some_and(|s| !s.eq_ignore_ascii_case("new"));
    let has_cwd = target.cwd.is_some();
    if !has_session && !has_cwd {
        return url;
    }
    {
        let mut pairs = url.query_pairs_mut();
        if let Some(session) = target.session.as_deref() {
            if !session.eq_ignore_ascii_case("new") {
                pairs.append_pair("session", session);
            }
        }
        if let Some(cwd) = target.cwd.as_deref() {
            pairs.append_pair("cwd", cwd);
        }
    }
    url
}

fn push_deep_link_to_webview(app: &AppHandle, target: &DeepLinkTarget) {
    let _ = app.emit(DEEP_LINK_EVENT, target);
    if let Some(window) = app.get_webview_window(crate::shell::WINDOW_LABEL) {
        if let Ok(json) = serde_json::to_string(target) {
            let safe_json = json.replace('<', "\\u003c");
            let script = format!(
                "window.dispatchEvent(new CustomEvent('dartbin:deep-link',{{detail:{safe_json}}}))"
            );
            let _ = window.eval(&script);
        }
    }
}

pub fn dispatch_deep_link(app: &AppHandle, target: DeepLinkTarget) {
    desktop_log(app, &format!("deep link activated: {}", target.raw));
    crate::shell::show_main_window(app);

    let actionable = target.cwd.is_some() || target.session.is_some();
    if !actionable {
        return;
    }

    if crate::shell::is_main_window_revealed()
        && app.get_webview_window(crate::shell::WINDOW_LABEL).is_some()
    {
        push_deep_link_to_webview(app, &target);
    } else if let Some(state) = app.try_state::<PendingDeepLink>() {
        if let Ok(mut slot) = state.0.lock() {
            *slot = Some(target);
        }
    }
}

pub fn flush_pending_deep_link(app: &AppHandle) {
    let pending = app
        .try_state::<PendingDeepLink>()
        .and_then(|state| state.0.lock().ok().and_then(|mut slot| slot.take()));
    if let Some(target) = pending {
        push_deep_link_to_webview(app, &target);
    }
}

#[tauri::command]
pub fn take_pending_deep_link(app: AppHandle) -> Option<DeepLinkTarget> {
    app.try_state::<PendingDeepLink>()
        .and_then(|state| state.0.lock().ok().and_then(|mut slot| slot.take()))
}

/// Registers `HKCU\Software\Classes\dartbin-pi` on Windows without admin rights so
/// portable builds and existing installs also respond to `dartbin-pi://` immediately.
#[cfg(all(windows, feature = "custom-protocol"))]
pub fn ensure_windows_protocol_registered() {
    use std::os::windows::process::CommandExt as _;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let exe_str = dunce::simplified(&exe).to_string_lossy().into_owned();
    let _ = std::thread::Builder::new()
        .name("register-protocol".into())
        .spawn(move || {
            let root_key = r"HKCU\Software\Classes\dartbin-pi";
            let cmd_key = r"HKCU\Software\Classes\dartbin-pi\shell\open\command";
            let cmd_val = format!("\"{exe_str}\" \"%1\"");

            let _ = std::process::Command::new("reg.exe")
                .args(["add", root_key, "/ve", "/d", "URL:DartBin Pi Protocol", "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
            let _ = std::process::Command::new("reg.exe")
                .args(["add", root_key, "/v", "URL Protocol", "/d", "", "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
            let _ = std::process::Command::new("reg.exe")
                .args(["add", cmd_key, "/ve", "/d", &cmd_val, "/f"])
                .creation_flags(CREATE_NO_WINDOW)
                .status();
        });
}

#[cfg(test)]
mod tests {
    use super::{apply_deep_link_to_startup_url, extract_deep_link_from_args, parse_deep_link};
    use tauri::Url;

    #[test]
    fn parses_workspace_and_session_query_parameters() {
        let hit = parse_deep_link(
            "dartbin-pi://open?workspace=/Volumes/N3500/dartbinagent&session=sess-42",
        )
        .expect("valid deep link");
        assert_eq!(hit.cwd.as_deref(), Some("/Volumes/N3500/dartbinagent"));
        assert_eq!(hit.session.as_deref(), Some("sess-42"));
    }

    #[test]
    fn decodes_percent_encoded_cjk_paths_and_session_routes() {
        let hit = parse_deep_link("dartbin-pi://open?cwd=%2FUsers%2Fdemo%2F%E5%B0%81%E7%A5%9E%E6%A6%9C")
            .expect("encoded path");
        assert_eq!(hit.cwd.as_deref(), Some("/Users/demo/封神榜"));
        assert_eq!(hit.session, None);

        let by_path = parse_deep_link("dartbin-pi://session/abc-123").expect("session path");
        assert_eq!(by_path.session.as_deref(), Some("abc-123"));
        assert_eq!(by_path.cwd, None);
    }

    #[test]
    fn rejects_non_dartbin_urls_and_extracts_from_cli_args() {
        assert!(parse_deep_link("about:blank").is_none());
        let extracted = extract_deep_link_from_args([
            "/Applications/DartBin Pi.app/Contents/MacOS/pi-agent-desktop",
            "dartbin-pi://open?workspace=/tmp/demo",
        ])
        .expect("found in args");
        assert_eq!(extracted.cwd.as_deref(), Some("/tmp/demo"));

        let base: Url = "http://127.0.0.1:38471".parse().unwrap();
        let startup = apply_deep_link_to_startup_url(&base, &extracted);
        assert_eq!(startup.as_str(), "http://127.0.0.1:38471/?cwd=%2Ftmp%2Fdemo");
    }
}
