use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use flate2::read::GzDecoder;
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};

const ABI: u32 = 1;
const MANIFEST: &str = "dartbin-runtime.json";
const REJECTED: &str = ".rejected";
const LAUNCHER: &str = "server/desktop-server.cjs";
const PI_PACKAGE: &str = "server/node_modules/@earendil-works/pi-coding-agent/package.json";
const MAX_ARCHIVE: u64 = 384 * 1024 * 1024;
const MAX_UNPACKED: u64 = 1024 * 1024 * 1024;
const MAX_METADATA: u64 = 16 * 1024;
const ENDPOINT: &str = "https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v1";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeManifest {
    abi: u32,
    version: Version,
    target: String,
}

#[derive(Deserialize)]
struct Release {
    version: Version,
    url: reqwest::Url,
    signature: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    version: Version,
    pending: Option<Version>,
    configured: bool,
    recovered: bool,
    can_restart: bool,
}

pub struct RuntimeState {
    version: Version,
    recovered: bool,
    installing: AtomicBool,
}

impl RuntimeState {
    pub fn new(version: Version, recovered: bool) -> Self {
        Self {
            version,
            recovered,
            installing: AtomicBool::new(false),
        }
    }
}

struct InstallGuard<'a>(&'a AtomicBool);

impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn key() -> Option<&'static str> {
    if !cfg!(feature = "custom-protocol") {
        return None;
    }
    Some(
        option_env!("DARTBIN_PI_RUNTIME_PUBLIC_KEY")
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .unwrap_or(include_str!("../../vendor/pi-runtime.pub").trim()),
    )
}

fn target() -> String {
    format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH)
}

pub fn bundled_version() -> Version {
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../resources/component-versions.json"))
            .expect("valid bundled component manifest");
    manifest["components"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|component| component["id"] == "pi")
        .and_then(|component| component["version"].as_str())
        .and_then(|version| Version::parse(version).ok())
        .expect("bundled Pi version in component manifest")
}

fn runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let public_key = key().ok_or("This desktop build has no Pi runtime signing key.")?;
    // A build with a different trust key must leave another channel's cache alone.
    let key_id = format!("{:x}", Sha256::digest(public_key.as_bytes()));
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(message)?
        .join("pi-runtime-v1")
        .join(&key_id[..24]))
}

fn read_metadata<T: serde::de::DeserializeOwned>(file: &Path) -> Result<T, String> {
    serde_json::from_reader(File::open(file).map_err(message)?.take(MAX_METADATA)).map_err(message)
}

fn stable(version: &Version) -> bool {
    version.pre.is_empty() && version.build.is_empty()
}

fn validate_runtime(dir: &Path) -> Result<RuntimeManifest, String> {
    let manifest: RuntimeManifest = read_metadata(&dir.join(MANIFEST))?;
    if manifest.abi != ABI || manifest.target != target() || !stable(&manifest.version) {
        return Err("The Pi runtime is incompatible with this desktop build.".into());
    }
    let pi: serde_json::Value = read_metadata(&dir.join(PI_PACKAGE))?;
    if pi["name"] != "@earendil-works/pi-coding-agent"
        || pi["version"].as_str() != Some(manifest.version.to_string().as_str())
        || !dir.join(LAUNCHER).is_file()
    {
        return Err("The Pi core in the archive does not match its manifest.".into());
    }
    Ok(manifest)
}

pub fn candidates(app: &AppHandle, newer_than: &Version) -> Vec<(Version, PathBuf)> {
    let mut versions: Vec<_> = runtime_dir(app)
        .ok()
        .and_then(|root| fs::read_dir(root).ok())
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let version = Version::parse(entry.file_name().to_str()?).ok()?;
            let path = entry.path();
            if version <= *newer_than || !stable(&version) || path.join(REJECTED).exists() {
                return None;
            }
            let manifest = validate_runtime(&path).ok()?;
            (version == manifest.version).then_some((version, path))
        })
        .collect();
    versions.sort_unstable_by(|left, right| right.0.cmp(&left.0));
    versions
}

pub fn reject(path: &Path) -> io::Result<()> {
    File::create(path.join(REJECTED)).map(drop)
}

#[tauri::command]
pub fn pi_runtime_status(app: AppHandle, state: State<'_, RuntimeState>) -> RuntimeStatus {
    RuntimeStatus {
        version: state.version.clone(),
        pending: candidates(&app, &state.version)
            .into_iter()
            .next()
            .map(|(version, _)| version),
        configured: key().is_some(),
        recovered: state.recovered,
        can_restart: true,
    }
}

#[tauri::command]
pub fn pi_runtime_restart(app: AppHandle, state: State<'_, RuntimeState>) -> Result<(), String> {
    if candidates(&app, &state.version).is_empty() {
        return Err("No Pi runtime update is ready to apply.".into());
    }
    crate::shell::restart::request(&app)
}

fn allowed_download(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some(
                "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

fn client() -> Result<reqwest::Client, String> {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .redirect(reqwest::redirect::Policy::custom(|redirect| {
            if redirect.previous().len() >= 5 || !allowed_download(redirect.url()) {
                redirect.error("unexpected Pi runtime release redirect")
            } else {
                redirect.follow()
            }
        }))
        .build()
        .map_err(message)
}

async fn release(client: &reqwest::Client, current: &Version) -> Result<Option<Release>, String> {
    let url = format!("{ENDPOINT}/manifest-{}.json", target());
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(message)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    response = response.error_for_status().map_err(message)?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(message)? {
        if bytes.len() + chunk.len() > MAX_METADATA as usize {
            return Err("Pi runtime release manifest is too large.".into());
        }
        bytes.extend(&chunk);
    }
    let release: Release = serde_json::from_slice(&bytes).map_err(message)?;
    if !allowed_download(&release.url) || !stable(&release.version) {
        return Err("Invalid Pi runtime release manifest.".into());
    }
    Ok((release.version > *current).then_some(release))
}

#[tauri::command]
pub async fn pi_runtime_check(state: State<'_, RuntimeState>) -> Result<Option<Version>, String> {
    key().ok_or("This desktop build has no Pi runtime signing key.")?;
    Ok(release(&client()?, &state.version)
        .await?
        .map(|release| release.version))
}

fn decode(value: &str) -> Result<String, String> {
    String::from_utf8(STANDARD.decode(value.trim()).map_err(message)?).map_err(message)
}

fn verify(file: &mut File, signature: &str, public_key: &str) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};

    let public_key = PublicKey::decode(&decode(public_key)?).map_err(message)?;
    let signature = Signature::decode(&decode(signature)?).map_err(message)?;
    let mut verifier = public_key.verify_stream(&signature).map_err(message)?;
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(message)?;
        if count == 0 {
            break;
        }
        verifier.update(&buffer[..count]);
    }
    verifier.finalize().map_err(message)?;
    file.seek(SeekFrom::Start(0)).map_err(message)?;
    Ok(())
}

fn unpack(file: impl Read, destination: &Path) -> Result<(), String> {
    let mut archive = tar::Archive::new(GzDecoder::new(file));
    let mut total = 0_u64;
    for entry in archive.entries().map_err(message)? {
        let mut entry = entry.map_err(message)?;
        let path = entry.path().map_err(message)?;
        if path.to_string_lossy().contains(['\\', ':'])
            || path
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err("Unsafe path in Pi runtime archive.".into());
        }
        let output = destination.join(path);
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            fs::create_dir_all(output).map_err(message)?;
            continue;
        }
        if !kind.is_file() {
            return Err("Unsupported entry in Pi runtime archive.".into());
        }
        total = total.saturating_add(entry.size());
        if total > MAX_UNPACKED {
            return Err("Unpacked Pi runtime is too large.".into());
        }
        fs::create_dir_all(output.parent().ok_or("Missing archive entry directory.")?)
            .map_err(message)?;
        let mut target = File::create_new(&output).map_err(message)?;
        io::copy(&mut entry, &mut target).map_err(message)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = entry.header().mode().map_err(message)?;
            target
                .set_permissions(fs::Permissions::from_mode(0o600 | mode & 0o155))
                .map_err(message)?;
        }
    }
    Ok(())
}

fn stage(
    mut archive: File,
    signature: &str,
    key: &str,
    root: &Path,
    current: &Version,
    expected: Option<&Version>,
) -> Result<Version, String> {
    if archive.metadata().map_err(message)?.len() > MAX_ARCHIVE {
        return Err("Pi runtime archive is too large.".into());
    }
    verify(&mut archive, signature, key)?;
    let temp = tempfile::tempdir_in(root).map_err(message)?;
    unpack(archive, temp.path())?;
    let manifest = validate_runtime(temp.path())?;
    if expected.is_some_and(|version| *version != manifest.version) || manifest.version <= *current
    {
        return Err("The signed runtime does not match the requested upgrade.".into());
    }
    let destination = root.join(manifest.version.to_string());
    if destination.join(REJECTED).is_file() {
        fs::remove_dir_all(&destination).map_err(message)?;
    }
    fs::rename(temp.path(), destination).map_err(message)?;
    Ok(manifest.version)
}

async fn download(
    client: &reqwest::Client,
    url: reqwest::Url,
    root: &Path,
) -> Result<File, String> {
    use std::io::{Seek, SeekFrom};

    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(message)?
        .error_for_status()
        .map_err(message)?;
    let mut file = tempfile::tempfile_in(root).map_err(message)?;
    let mut total = 0_u64;
    while let Some(chunk) = response.chunk().await.map_err(message)? {
        total = total.saturating_add(chunk.len() as u64);
        if total > MAX_ARCHIVE {
            return Err("Pi runtime archive is too large.".into());
        }
        file.write_all(&chunk).map_err(message)?;
    }
    file.seek(SeekFrom::Start(0)).map_err(message)?;
    Ok(file)
}

#[tauri::command]
pub async fn pi_runtime_install(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    version: Version,
) -> Result<Version, String> {
    let key = key().ok_or("This desktop build has no Pi runtime signing key.")?;
    if state.installing.swap(true, Ordering::AcqRel) {
        return Err("A Pi runtime installation is already in progress.".into());
    }
    let _guard = InstallGuard(&state.installing);
    if let Some((pending, _)) = candidates(&app, &state.version).first() {
        return Ok(pending.clone());
    }
    let root = runtime_dir(&app)?;
    fs::create_dir_all(&root).map_err(message)?;
    let current = state.version.clone();
    let client = client()?;
    let update = release(&client, &current)
        .await?
        .ok_or("No compatible runtime update is available.")?;
    if version != update.version {
        return Err("The published Pi runtime has changed. Check for updates again.".into());
    }
    let archive = download(&client, update.url, &root).await?;
    tauri::async_runtime::spawn_blocking(move || {
        stage(
            archive,
            &update.signature,
            key,
            &root,
            &current,
            Some(&version),
        )
    })
    .await
    .map_err(message)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use tar::{Builder, EntryType, Header};

    #[test]
    #[ignore = "downloads from the public update channel"]
    fn published_runtime_downloads_and_stages() {
        tauri::async_runtime::block_on(async {
            let client = client().unwrap();
            let current = bundled_version();
            let update = release(&client, &current)
                .await
                .unwrap()
                .expect("published runtime");
            let root = tempfile::tempdir().unwrap();
            let archive = download(&client, update.url, root.path()).await.unwrap();
            let version = stage(
                archive,
                &update.signature,
                key().unwrap(),
                root.path(),
                &current,
                Some(&update.version),
            )
            .unwrap();
            assert_eq!(version, update.version);
        });
    }

    #[test]
    fn runtime_archive_rejects_symlinks() {
        let mut archive = Builder::new(GzEncoder::new(Vec::new(), Compression::fast()));
        let mut header = Header::new_gnu();
        header.set_entry_type(EntryType::Symlink);
        header.set_size(0);
        archive
            .append_link(&mut header, "server/link", "../outside")
            .unwrap();
        let bytes = archive.into_inner().unwrap().finish().unwrap();
        let target = tempfile::tempdir().unwrap();
        assert!(unpack(&bytes[..], target.path()).is_err());
        assert!(!target.path().join("server/link").exists());
    }

    #[test]
    fn validation_checks_platform_and_pi_package_version() {
        let target_dir = tempfile::tempdir().unwrap();
        let path = target_dir.path();
        let package = path.join(PI_PACKAGE);
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(path.join(LAUNCHER), "// fixture").unwrap();
        fs::write(
            &package,
            r#"{"name":"@earendil-works/pi-coding-agent","version":"1.9.0"}"#,
        )
        .unwrap();
        let mut manifest = RuntimeManifest {
            abi: ABI,
            version: Version::new(1, 9, 0),
            target: target(),
        };
        let manifest_path = path.join(MANIFEST);
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(path).is_ok());
        manifest.version = Version::new(1, 8, 0);
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(path).is_err());
        manifest.version = Version::new(1, 9, 0);
        manifest.abi += 1;
        fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(path).is_err());
    }

    #[test]
    #[ignore = "requires DARTBIN_TEST_RUNTIME_ARCHIVE and DARTBIN_TEST_RUNTIME_PUBLIC_KEY"]
    fn signed_distribution_stages_and_rejects_tampering() {
        let archive = PathBuf::from(std::env::var_os("DARTBIN_TEST_RUNTIME_ARCHIVE").unwrap());
        let mut signature_path = archive.as_os_str().to_os_string();
        signature_path.push(".sig");
        let signature = fs::read_to_string(signature_path).unwrap();
        let key = fs::read_to_string(std::env::var_os("DARTBIN_TEST_RUNTIME_PUBLIC_KEY").unwrap())
            .unwrap();
        let target = tempfile::tempdir().unwrap();
        let version = stage(
            File::open(&archive).unwrap(),
            &signature,
            &key,
            target.path(),
            &bundled_version(),
            None,
        )
        .unwrap();
        let installed = target.path().join(version.to_string());
        assert!(validate_runtime(&installed).is_ok());
        reject(&installed).unwrap();
        assert!(installed.join(REJECTED).exists());

        let tampered = target.path().join("tampered.tar.gz");
        fs::copy(&archive, &tampered).unwrap();
        fs::OpenOptions::new()
            .append(true)
            .open(&tampered)
            .unwrap()
            .write_all(b"modified")
            .unwrap();
        let error = stage(
            File::open(tampered).unwrap(),
            &signature,
            &key,
            target.path(),
            &bundled_version(),
            None,
        )
        .unwrap_err();
        assert!(error.to_ascii_lowercase().contains("signature"), "{error}");
    }
}
