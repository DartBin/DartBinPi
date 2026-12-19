//! DartBin Pi 版本检查（拉取官网签名 version.json 并 fail-closed 验签）。

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Duration;

use crate::update_sign::{self, ManifestMeta, PackageLine};

/// 默认更新清单地址（按平台分通道，可通过编译期 `DARTBIN_PI_UPDATE_MANIFEST_URL` 覆盖）。
#[cfg(target_os = "windows")]
const PLATFORM_VERSION_URL: &str = "https://dartbin.online/dartbin-pi/windows/version.json";
#[cfg(target_os = "macos")]
const PLATFORM_VERSION_URL: &str = "https://dartbin.online/dartbin-pi/macos/version.json";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const PLATFORM_VERSION_URL: &str = "https://dartbin.online/dartbin-pi/version.json";

const DEFAULT_VERSION_URL: &str = match option_env!("DARTBIN_PI_UPDATE_MANIFEST_URL") {
    Some(url) => url,
    None => PLATFORM_VERSION_URL,
};

/// Tauri 原生更新清单地址（按平台分通道，可通过编译期 `DARTBIN_PI_TAURI_UPDATER_URL` 覆盖）。
#[cfg(target_os = "windows")]
const PLATFORM_TAURI_UPDATER_URL: &str =
    "https://dartbin.online/dartbin-pi/windows/tauri-latest.json";
#[cfg(target_os = "macos")]
const PLATFORM_TAURI_UPDATER_URL: &str =
    "https://dartbin.online/dartbin-pi/macos/tauri-latest.json";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
const PLATFORM_TAURI_UPDATER_URL: &str =
    "https://dartbin.online/dartbin-pi/tauri-latest.json";

const DEFAULT_TAURI_UPDATER_URL: &str = match option_env!("DARTBIN_PI_TAURI_UPDATER_URL") {
    Some(url) => url,
    None => PLATFORM_TAURI_UPDATER_URL,
};

/// 找不到清单里 page 字段时的默认下载页。
pub const DEFAULT_DOWNLOAD_PAGE: &str = "https://dartbin.online/dartbin-pi/download/";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UpdatePackage {
    pub kind: String,
    pub url: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub has_update: bool,
    /// 当前版本低于 min_supported_version，或清单显式标记 mandatory。
    pub mandatory: bool,
    pub latest_version: String,
    pub current_version: String,
    pub notes: Option<String>,
    pub page: String,
    /// 按当前系统/架构选出的安装包；无可用包时为 None。
    pub package: Option<UpdatePackage>,
    /// 本次生效的升级引擎：`"tauri"`（原生静默更新优先）或 `"custom"`（降级为自研签名安装包）。
    #[serde(default)]
    pub engine: String,
    /// 若原生检查失败并自动降级到自研更新器，携带原因摘要。
    #[serde(default)]
    pub fallback_reason: Option<String>,
    /// 是否为 Windows 便携版（便携版不走原生覆盖安装）。
    #[serde(default)]
    pub portable: bool,
}

#[derive(Debug, Deserialize)]
pub(crate) struct VersionManifest {
    pub(crate) version: String,
    #[serde(default)]
    pub(crate) notes: Option<String>,
    #[serde(default)]
    pub(crate) mandatory: bool,
    #[serde(default)]
    pub(crate) min_supported_version: Option<String>,
    #[serde(default)]
    pub(crate) page: Option<String>,
    #[serde(default)]
    pub(crate) platforms: std::collections::HashMap<String, Vec<UpdatePackage>>,
    /// ed25519 签名（base64）。缺失即拒绝。
    #[serde(default)]
    pub(crate) signature: Option<String>,
}

pub(crate) fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("初始化网络客户端失败: {e}"))
}

pub(crate) fn verify_manifest(manifest: &VersionManifest) -> Result<(), String> {
    let lines: Vec<PackageLine> = manifest
        .platforms
        .iter()
        .flat_map(|(platform, list)| {
            list.iter().map(|p| PackageLine {
                platform: platform.clone(),
                kind: p.kind.clone(),
                size: p.size,
                sha256: p.sha256.clone(),
                url: p.url.clone(),
            })
        })
        .collect();

    if lines.is_empty() {
        return Err("更新清单为空".into());
    }

    let meta = ManifestMeta {
        page: manifest.page.clone().unwrap_or_default(),
        mandatory: manifest.mandatory,
        min_supported_version: manifest.min_supported_version.clone().unwrap_or_default(),
    };
    let payload = update_sign::canonical_payload(&manifest.version, &meta, lines);
    update_sign::verify_manifest_signature(&payload, manifest.signature.as_deref().unwrap_or(""))
}

pub(crate) async fn fetch_verified_manifest_from(
    client: &reqwest::Client,
    url: &str,
) -> Result<VersionManifest, String> {
    let url = url.trim();
    if url.is_empty() {
        return Err("更新通道尚未配置".into());
    }
    let resp = client
        .get(url)
        .header("Accept", "application/json")
        .header("User-Agent", "DartBin-Pi")
        .send()
        .await
        .map_err(|e| format!("请求更新清单失败: {e}"))?;

    if !resp.status().is_success() {
        return Err(format!("更新服务返回错误: {}", resp.status()));
    }

    let manifest: VersionManifest = resp
        .json()
        .await
        .map_err(|e| format!("解析更新清单失败: {e}"))?;

    verify_manifest(&manifest)?;
    Ok(manifest)
}

pub(crate) async fn fetch_verified_manifest(
    client: &reqwest::Client,
) -> Result<VersionManifest, String> {
    fetch_verified_manifest_from(client, DEFAULT_VERSION_URL).await
}

impl VersionManifest {
    pub(crate) fn find_package_by_url(&self, url: &str) -> Option<&UpdatePackage> {
        let wanted = url.trim();
        self.platforms
            .values()
            .flat_map(|list| list.iter())
            .find(|p| p.url.trim() == wanted)
    }
}

pub(crate) fn platform_key() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86" => "i686",
        "arm" => "armv7",
        other => other,
    };
    format!("{os}-{arch}")
}

#[cfg(target_os = "windows")]
fn windows_installed_by_nsis() -> bool {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|dir| dir.join("uninstall.exe").exists()))
        .unwrap_or(false)
}

#[cfg(not(target_os = "windows"))]
fn windows_installed_by_nsis() -> bool {
    false
}

fn select_package(list: &[UpdatePackage]) -> Option<UpdatePackage> {
    if list.is_empty() {
        return None;
    }

    let priority: Vec<&str> = if cfg!(target_os = "windows") {
        if windows_installed_by_nsis() {
            vec!["nsis", "msi"]
        } else {
            vec!["msi", "nsis"]
        }
    } else if cfg!(target_os = "macos") {
        vec!["dmg"]
    } else {
        vec![]
    };

    for kind in priority {
        if let Some(found) = list.iter().find(|p| p.kind == kind) {
            return Some(found.clone());
        }
    }
    list.iter().find(|p| p.kind != "portable").cloned()
}

fn normalize_version_str(v: &str) -> String {
    v.trim().trim_start_matches(['v', 'V']).to_string()
}

pub(crate) fn compare_versions(a: &str, b: &str) -> Ordering {
    fn parse(v: &str) -> Vec<u32> {
        v.trim()
            .trim_start_matches(['v', 'V'])
            .split('.')
            .filter_map(|s| s.trim().parse().ok())
            .collect()
    }
    let pa = parse(a);
    let pb = parse(b);
    let len = pa.len().max(pb.len());
    for i in 0..len {
        let va = *pa.get(i).unwrap_or(&0);
        let vb = *pb.get(i).unwrap_or(&0);
        match va.cmp(&vb) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

pub(crate) async fn check_update_from(
    url: &str,
    current_version: String,
) -> Result<UpdateInfo, String> {
    let client = build_http_client(12)?;
    let manifest = fetch_verified_manifest_from(&client, url).await?;

    let latest = normalize_version_str(&manifest.version);
    let has_update = compare_versions(&latest, &current_version) == Ordering::Greater;

    let below_min = manifest
        .min_supported_version
        .as_deref()
        .map(|min| compare_versions(&current_version, min) == Ordering::Less)
        .unwrap_or(false);
    let mandatory = manifest.mandatory || below_min;

    let package = manifest
        .platforms
        .get(&platform_key())
        .and_then(|list| select_package(list));

    Ok(UpdateInfo {
        has_update,
        mandatory,
        latest_version: latest,
        current_version,
        notes: manifest.notes,
        page: manifest
            .page
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_DOWNLOAD_PAGE.to_string()),
        package,
        engine: "custom".into(),
        fallback_reason: None,
        portable: crate::is_portable_mode(),
    })
}

#[derive(Debug, Clone)]
pub(crate) struct NativeCheckSummary {
    pub(crate) version: String,
    pub(crate) notes: Option<String>,
}

/// 合并 Tauri 原生检查结果与自研签名清单检查结果：
/// - 优先使用 Tauri 原生升级（`engine = "tauri"`）；
/// - 便携版、Windows MSI 安装、原生通道报错或原生无更新但自研签名清单有更新时，自动降级到 `"custom"`；
/// - 返回 `(UpdateInfo, keep_native_handle)`。
pub(crate) fn merge_check_results_with_policy(
    current_version: &str,
    portable: bool,
    native_disabled_reason: Option<&str>,
    native_res: Result<Option<NativeCheckSummary>, String>,
    custom_res: Result<UpdateInfo, String>,
) -> Result<(UpdateInfo, bool), String> {
    if portable {
        return custom_res.map(|mut info| {
            info.engine = "custom".into();
            info.portable = true;
            info.fallback_reason = None;
            (info, false)
        });
    }

    if let Some(reason) = native_disabled_reason {
        return custom_res.map(|mut info| {
            info.portable = false;
            if info.has_update {
                info.engine = "custom".into();
                info.fallback_reason = Some(reason.to_string());
            } else {
                info.engine = "tauri".into();
                info.fallback_reason = None;
            }
            (info, false)
        });
    }

    match (native_res, custom_res) {
        (Ok(Some(native)), Ok(custom)) => {
            let latest = normalize_version_str(&native.version);
            let notes = custom
                .notes
                .filter(|s| !s.trim().is_empty())
                .or(native.notes);
            let info = UpdateInfo {
                has_update: true,
                mandatory: custom.mandatory,
                latest_version: latest,
                current_version: current_version.to_string(),
                notes,
                page: custom.page,
                // 保留自研签名安装包信息：一旦原生下载/安装失败，无缝自动降级到安装包。
                package: custom.package,
                engine: "tauri".into(),
                fallback_reason: None,
                portable: false,
            };
            Ok((info, true))
        }
        (Ok(Some(native)), Err(_custom_err)) => {
            let latest = normalize_version_str(&native.version);
            let info = UpdateInfo {
                has_update: true,
                mandatory: false,
                latest_version: latest,
                current_version: current_version.to_string(),
                notes: native.notes,
                page: DEFAULT_DOWNLOAD_PAGE.to_string(),
                package: None,
                engine: "tauri".into(),
                fallback_reason: None,
                portable: false,
            };
            Ok((info, true))
        }
        (Ok(None), Ok(mut custom)) => {
            if custom.has_update {
                custom.engine = "custom".into();
                custom.fallback_reason =
                    Some("原生更新通道暂未同步到最新版本，已自动切换为签名安装包通道".into());
                custom.portable = false;
                Ok((custom, false))
            } else {
                custom.engine = "tauri".into();
                custom.fallback_reason = None;
                custom.portable = false;
                Ok((custom, false))
            }
        }
        (Ok(None), Err(_custom_err)) => Ok((
            UpdateInfo {
                has_update: false,
                mandatory: false,
                latest_version: current_version.to_string(),
                current_version: current_version.to_string(),
                notes: None,
                page: DEFAULT_DOWNLOAD_PAGE.to_string(),
                package: None,
                engine: "tauri".into(),
                fallback_reason: None,
                portable: false,
            },
            false,
        )),
        (Err(native_err), Ok(mut custom)) => {
            custom.engine = "custom".into();
            custom.fallback_reason = Some(native_err);
            custom.portable = false;
            Ok((custom, false))
        }
        (Err(native_err), Err(custom_err)) => Err(format!(
            "检查更新失败（原生通道：{native_err}；降级通道：{custom_err}）"
        )),
    }
}

#[cfg(test)]
pub(crate) fn merge_check_results(
    current_version: &str,
    portable: bool,
    native_res: Result<Option<NativeCheckSummary>, String>,
    custom_res: Result<UpdateInfo, String>,
) -> Result<(UpdateInfo, bool), String> {
    merge_check_results_with_policy(current_version, portable, None, native_res, custom_res)
}

async fn try_check_tauri_native(
    app: &tauri::AppHandle,
    current_version: &str,
) -> Result<Option<tauri_plugin_updater::Update>, String> {
    use tauri::Manager;
    use tauri_plugin_updater::UpdaterExt;

    if !app
        .try_state::<crate::TauriUpdaterAvailable>()
        .is_some_and(|s| s.0)
    {
        return Err("原生更新插件未启用".into());
    }

    let current_owned = current_version.to_string();
    let mut builder = app
        .updater_builder()
        .timeout(Duration::from_secs(12))
        .version_comparator(move |_pkg_ver, remote| {
            compare_versions(&remote.version.to_string(), &current_owned) == Ordering::Greater
        });

    #[cfg(target_os = "windows")]
    {
        let handle = app.clone();
        builder = builder.on_before_exit(move || {
            if let Some(server) = handle.try_state::<crate::DesktopServer>() {
                server.stop_for_restart();
            }
        });
    }

    let updater_url = DEFAULT_TAURI_UPDATER_URL.trim();
    if !updater_url.is_empty() {
        let parsed =
            tauri::Url::parse(updater_url).map_err(|e| format!("无效的原生更新地址: {e}"))?;
        builder = builder
            .endpoints(vec![parsed])
            .map_err(|e| format!("配置原生更新地址失败: {e}"))?;
    }

    let updater = builder
        .build()
        .map_err(|e| format!("初始化原生更新器失败: {e}"))?;
    updater
        .check()
        .await
        .map_err(|e| format!("原生更新检查失败: {e}"))
}

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn check_update(
    app: tauri::AppHandle,
    upgrade_state: tauri::State<'_, crate::upgrade::UpgradeState>,
    current_version: Option<String>,
) -> Result<UpdateInfo, String> {
    let current = current_version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    let portable = crate::is_portable_mode();
    let native_disabled_reason: Option<&'static str> =
        if cfg!(target_os = "windows") && !portable && !windows_installed_by_nsis() {
            Some("检测到当前通过 MSI 安装，已自动使用签名 MSI 安装包通道更新")
        } else {
            None
        };

    let (native_raw, custom_res) = if portable || native_disabled_reason.is_some() {
        (
            Ok(None),
            check_update_from(DEFAULT_VERSION_URL, current.clone()).await,
        )
    } else {
        tokio::join!(
            try_check_tauri_native(&app, &current),
            check_update_from(DEFAULT_VERSION_URL, current.clone()),
        )
    };

    let (native_handle, native_summary) = match native_raw {
        Ok(Some(update)) => {
            let summary = NativeCheckSummary {
                version: update.version.clone(),
                notes: update.body.clone(),
            };
            (Some(update), Ok(Some(summary)))
        }
        Ok(None) => (None, Ok(None)),
        Err(err) => (None, Err(err)),
    };

    let merged = merge_check_results_with_policy(
        &current,
        portable,
        native_disabled_reason,
        native_summary,
        custom_res,
    );
    match merged {
        Ok((info, keep_native)) => {
            if keep_native {
                upgrade_state.set_native_update(native_handle).await;
            } else {
                upgrade_state.set_native_update(None).await;
            }
            crate::logging::desktop_log(
                &app,
                &format!(
                    "check_update ok engine={} current={} latest={} has_update={} mandatory={} fallback={:?}",
                    info.engine,
                    info.current_version,
                    info.latest_version,
                    info.has_update,
                    info.mandatory,
                    info.fallback_reason
                ),
            );
            Ok(info)
        }
        Err(err) => {
            upgrade_state.set_native_update(None).await;
            crate::logging::desktop_log(
                &app,
                &format!("check_update failed current={current}: {err}"),
            );
            Err(err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use ed25519_dalek::Signer;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn serve_json_once(body: String) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 2048];
                let _ = sock.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(body.as_bytes()).await;
                let _ = sock.flush().await;
            }
        });
        (format!("http://{addr}/version.json"), handle)
    }

    fn signed_manifest_json(
        version: &str,
        mandatory: bool,
        min_supported: &str,
    ) -> Option<String> {
        let key = crate::update_sign::tests::local_signing_key()?;
        let pk = platform_key();
        let pkg_url = "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg";
        let pkg_sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let meta = ManifestMeta {
            page: DEFAULT_DOWNLOAD_PAGE.into(),
            mandatory,
            min_supported_version: min_supported.into(),
        };
        let payload = update_sign::canonical_payload(
            version,
            &meta,
            vec![PackageLine {
                platform: pk.clone(),
                kind: "dmg".into(),
                size: 1024,
                sha256: pkg_sha.into(),
                url: pkg_url.into(),
            }],
        );
        let sig = base64::engine::general_purpose::STANDARD
            .encode(key.sign(payload.as_bytes()).to_bytes());
        let json = serde_json::json!({
            "version": version,
            "mandatory": mandatory,
            "min_supported_version": min_supported,
            "notes": "Test release notes",
            "page": DEFAULT_DOWNLOAD_PAGE,
            "platforms": {
                pk: [{
                    "kind": "dmg",
                    "url": pkg_url,
                    "size": 1024,
                    "sha256": pkg_sha
                }]
            },
            "signature_algorithm": "ed25519",
            "signature": sig
        });
        Some(json.to_string())
    }

    #[test]
    fn semver_comparison_handles_multi_digit_and_prefix() {
        assert_eq!(compare_versions("0.1.0", "0.1.0"), Ordering::Equal);
        assert_eq!(compare_versions("v0.1.1", "0.1.0"), Ordering::Greater);
        assert_eq!(compare_versions("0.10.0", "0.2.0"), Ordering::Greater);
        assert_eq!(compare_versions("0.1", "0.1.0"), Ordering::Equal);
    }

    #[tokio::test]
    async fn check_update_accepts_valid_signed_manifest_and_flags_mandatory() {
        let Some(body) = signed_manifest_json("0.2.0", false, "0.1.5") else {
            return;
        };
        let (url, server) = serve_json_once(body).await;
        let info = check_update_from(&url, "0.1.0".into())
            .await
            .expect("valid manifest should verify");
        server.await.ok();

        assert!(info.has_update);
        assert!(info.mandatory, "current < min_supported_version must force mandatory");
        assert_eq!(info.latest_version, "0.2.0");
        assert!(info.package.is_some());
    }

    #[tokio::test]
    async fn check_update_rejects_tampered_manifest() {
        let Some(body) = signed_manifest_json("0.2.0", false, "0.1.0") else {
            return;
        };
        let tampered = body.replace("macos-arm64.dmg", "evil.dmg");
        let (url, server) = serve_json_once(tampered).await;
        let err = check_update_from(&url, "0.1.0".into())
            .await
            .expect_err("tampered manifest must fail verification");
        server.await.ok();
        assert!(err.contains("验签失败"), "unexpected error: {err}");
    }

    #[test]
    fn updater_commands_are_permitted_in_remote_capability() {
        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let perms = std::fs::read_to_string(manifest_dir.join("permissions/desktop-shell.toml"))
            .expect("read desktop-shell.toml");
        let cap = std::fs::read_to_string(manifest_dir.join("capabilities/desktop-updater.json"))
            .expect("read desktop-updater.json");

        assert!(
            cap.contains("\"allow-app-updater\""),
            "desktop-updater.json must grant allow-app-updater for remote 127.0.0.1 webview"
        );
        for cmd in [
            "get_app_version",
            "check_update",
            "download_update",
            "cancel_update_download",
            "install_update",
        ] {
            assert!(
                perms.contains(&format!("\"{cmd}\"")),
                "desktop-shell.toml must allow updater command `{cmd}`"
            );
        }
    }

    fn dummy_custom_info(has_update: bool, latest: &str) -> UpdateInfo {
        UpdateInfo {
            has_update,
            mandatory: false,
            latest_version: latest.into(),
            current_version: "0.1.1".into(),
            notes: Some("自定义中文更新日志".into()),
            page: DEFAULT_DOWNLOAD_PAGE.into(),
            package: Some(UpdatePackage {
                kind: "dmg".into(),
                url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg".into(),
                size: 50_000_000,
                sha256: "abc123".into(),
            }),
            engine: "custom".into(),
            fallback_reason: None,
            portable: false,
        }
    }

    #[test]
    fn merge_prefers_tauri_native_and_preserves_custom_fallback_package() {
        let (info, keep_native) = merge_check_results(
            "0.1.1",
            false,
            Ok(Some(NativeCheckSummary {
                version: "0.1.2".into(),
                notes: Some("Native notes".into()),
            })),
            Ok(dummy_custom_info(true, "0.1.2")),
        )
        .expect("merge succeeds");
        assert!(keep_native);
        assert_eq!(info.engine, "tauri");
        assert!(info.has_update);
        assert_eq!(info.latest_version, "0.1.2");
        assert_eq!(info.notes.as_deref(), Some("自定义中文更新日志"));
        assert!(info.package.is_some(), "must keep fallback package for mid-download/install downgrade");
        assert!(info.fallback_reason.is_none());
    }

    #[test]
    fn merge_falls_back_to_custom_when_tauri_native_fails() {
        let (info, keep_native) = merge_check_results(
            "0.1.1",
            false,
            Err("endpoint 503".into()),
            Ok(dummy_custom_info(true, "0.1.2")),
        )
        .expect("fallback to custom must succeed");
        assert!(!keep_native);
        assert_eq!(info.engine, "custom");
        assert!(info.has_update);
        assert_eq!(info.fallback_reason.as_deref(), Some("endpoint 503"));
    }

    #[test]
    fn merge_falls_back_to_custom_when_native_has_no_update_but_custom_does() {
        let (info, keep_native) = merge_check_results(
            "0.1.1",
            false,
            Ok(None),
            Ok(dummy_custom_info(true, "0.1.2")),
        )
        .expect("fallback when native lags");
        assert!(!keep_native);
        assert_eq!(info.engine, "custom");
        assert!(info.has_update);
        assert!(info.fallback_reason.is_some());
    }

    #[test]
    fn merge_forces_custom_engine_in_portable_mode() {
        let (info, keep_native) = merge_check_results(
            "0.1.1",
            true,
            Ok(Some(NativeCheckSummary {
                version: "0.1.2".into(),
                notes: None,
            })),
            Ok(dummy_custom_info(true, "0.1.2")),
        )
        .expect("portable uses custom");
        assert!(!keep_native);
        assert_eq!(info.engine, "custom");
        assert!(info.portable);
    }

    #[test]
    fn merge_forces_custom_msi_when_windows_not_installed_by_nsis() {
        let (info, keep_native) = merge_check_results_with_policy(
            "0.1.1",
            false,
            Some("检测到当前通过 MSI 安装，已自动使用签名 MSI 安装包通道更新"),
            Ok(None),
            Ok(dummy_custom_info(true, "0.1.2")),
        )
        .expect("MSI install uses custom installer channel");
        assert!(!keep_native);
        assert_eq!(info.engine, "custom");
        assert!(!info.portable);
        assert!(info
            .fallback_reason
            .as_deref()
            .is_some_and(|r| r.contains("MSI")));
    }

    #[test]
    fn merge_errors_when_both_native_and_custom_fail() {
        let err = merge_check_results(
            "0.1.1",
            false,
            Err("native down".into()),
            Err("custom down".into()),
        )
        .expect_err("both failing must return error");
        assert!(err.contains("native down"));
        assert!(err.contains("custom down"));
    }

    #[test]
    fn default_updater_urls_are_scoped_per_platform() {
        #[cfg(target_os = "windows")]
        {
            assert!(DEFAULT_VERSION_URL.ends_with("/dartbin-pi/windows/version.json"));
            assert!(DEFAULT_TAURI_UPDATER_URL.ends_with("/dartbin-pi/windows/tauri-latest.json"));
        }
        #[cfg(target_os = "macos")]
        {
            assert!(DEFAULT_VERSION_URL.ends_with("/dartbin-pi/macos/version.json"));
            assert!(DEFAULT_TAURI_UPDATER_URL.ends_with("/dartbin-pi/macos/tauri-latest.json"));
        }
    }

    #[tokio::test]
    #[ignore = "live network check against platform version.json"]
    async fn live_manifest_check_verifies_production_endpoint() {
        let info = check_update_from(DEFAULT_VERSION_URL, "0.1.0".into())
            .await
            .expect("live production version.json should fetch and pass ed25519 verification");
        eprintln!("live check_update_from result: {info:#?}");
        assert!(
            !info.latest_version.is_empty(),
            "latest_version must be populated"
        );
        assert!(
            info.package.is_some(),
            "current platform ({}) must have a package in live version.json",
            platform_key()
        );
    }
}
