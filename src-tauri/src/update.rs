//! DartBin Pi 版本检查（拉取官网签名 version.json 并 fail-closed 验签）。

use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Duration;

use crate::update_sign::{self, ManifestMeta, PackageLine};

/// 默认更新清单地址（可通过编译期 `DARTBIN_PI_UPDATE_MANIFEST_URL` 覆盖）。
const DEFAULT_VERSION_URL: &str = match option_env!("DARTBIN_PI_UPDATE_MANIFEST_URL") {
    Some(url) => url,
    None => "https://dartbin.online/dartbin-pi/version.json",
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

pub(crate) fn compare_versions(a: &str, b: &str) -> Ordering {
    fn parse(v: &str) -> Vec<u32> {
        v.trim()
            .trim_start_matches(|c: char| c == 'v' || c == 'V')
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

    let latest = manifest
        .version
        .trim()
        .trim_start_matches(|c: char| c == 'v' || c == 'V')
        .to_string();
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
    })
}

#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub async fn check_update(current_version: Option<String>) -> Result<UpdateInfo, String> {
    let current = current_version
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());
    check_update_from(DEFAULT_VERSION_URL, current).await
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
}
