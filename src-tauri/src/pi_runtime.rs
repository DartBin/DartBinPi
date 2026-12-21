use std::{
    cmp::Ordering,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering as AtomicOrdering},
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
const ENDPOINTS: &[&str] = &[
    "https://dartbin.online/dartbin-pi/runtime/v1",
    "https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v1",
];

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeManifest {
    abi: u32,
    version: Version,
    #[serde(default)]
    pi_web_version: Option<Version>,
    #[serde(default)]
    overlay_hash: Option<String>,
    target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuntimeIdentity {
    pub version: Version,
    pub pi_web_version: Option<Version>,
    pub overlay_hash: Option<String>,
}

impl RuntimeIdentity {
    pub fn new(
        version: Version,
        pi_web_version: Option<Version>,
        overlay_hash: Option<String>,
    ) -> Self {
        Self {
            version,
            pi_web_version,
            overlay_hash,
        }
    }

    pub fn bundle_id(&self) -> String {
        bundle_id(
            &self.version,
            self.pi_web_version.as_ref(),
            self.overlay_hash.as_deref(),
        )
    }
}

pub struct RuntimeCandidate {
    pub identity: RuntimeIdentity,
    pub bundle_id: String,
    pub path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    version: Version,
    #[serde(default)]
    pi_web_version: Option<Version>,
    #[serde(default)]
    overlay_hash: Option<String>,
    url: reqwest::Url,
    #[serde(default)]
    mirrors: Vec<reqwest::Url>,
    #[serde(default)]
    sha256: Option<String>,
    signature: String,
}

impl Release {
    fn identity(&self) -> RuntimeIdentity {
        RuntimeIdentity::new(
            self.version.clone(),
            self.pi_web_version.clone(),
            normalize_overlay_hash(self.overlay_hash.as_deref()),
        )
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    version: Version,
    pi_web_version: Option<Version>,
    overlay_hash: Option<String>,
    bundle_id: String,
    pending: Option<String>,
    configured: bool,
    recovered: bool,
    can_restart: bool,
}

pub struct RuntimeState {
    identity: RuntimeIdentity,
    recovered: bool,
    installing: AtomicBool,
}

impl RuntimeState {
    pub fn new(identity: RuntimeIdentity, recovered: bool) -> Self {
        Self {
            identity,
            recovered,
            installing: AtomicBool::new(false),
        }
    }
}

struct InstallGuard<'a>(&'a AtomicBool);

impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, AtomicOrdering::Release);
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

fn normalize_overlay_hash(value: Option<&str>) -> Option<String> {
    let trimmed = value?.trim().to_ascii_lowercase();
    if (4..=64).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(trimmed)
    } else {
        None
    }
}

fn valid_overlay_field(value: Option<&str>) -> bool {
    match value {
        None => true,
        Some(raw) => {
            let trimmed = raw.trim();
            trimmed.is_empty() || normalize_overlay_hash(Some(trimmed)).is_some()
        }
    }
}

/// Deterministic, filesystem-safe cache directory key for a server-bundle.
/// Legacy Pi-only bundles keep the plain `<pi>` name for backwards compatibility.
pub fn bundle_id(
    version: &Version,
    pi_web_version: Option<&Version>,
    overlay_hash: Option<&str>,
) -> String {
    let normalized_hash = normalize_overlay_hash(overlay_hash);
    match (pi_web_version, normalized_hash) {
        (None, None) => version.to_string(),
        (Some(web), None) => format!("{version}_web-{web}"),
        (None, Some(hash)) => format!("{version}_{hash}"),
        (Some(web), Some(hash)) => format!("{version}_web-{web}_{hash}"),
    }
}

fn parse_bundled_identity(raw: &str) -> RuntimeIdentity {
    let manifest: serde_json::Value =
        serde_json::from_str(raw).expect("bundled component manifest JSON");
    let find_component = |id: &str| {
        manifest["components"]
            .as_array()?
            .iter()
            .find(|component| component["id"] == id)
            .and_then(|component| component["version"].as_str())
            .and_then(|version| Version::parse(version).ok())
    };
    let version = find_component("pi").expect("bundled Pi version in component manifest");
    let overlay_hash = normalize_overlay_hash(manifest["overlayHash"].as_str());
    RuntimeIdentity::new(version, find_component("pi-web"), overlay_hash)
}

pub fn bundled_identity() -> RuntimeIdentity {
    parse_bundled_identity(include_str!("../resources/component-versions.json"))
}

fn compare_bundle_identity(left: &RuntimeIdentity, right: &RuntimeIdentity) -> Ordering {
    match left.version.cmp(&right.version) {
        Ordering::Equal => {}
        ord => return ord,
    }
    match (&left.pi_web_version, &right.pi_web_version) {
        (Some(l), Some(r)) => match l.cmp(r) {
            Ordering::Equal => {}
            ord => return ord,
        },
        (Some(_), None) => return Ordering::Greater,
        (None, Some(_)) => return Ordering::Less,
        (None, None) => {}
    }
    Ordering::Equal
}

/// Compare two server-bundle identities so a pi-web or overlay-only upgrade can
/// also be recognized even when the underlying Pi core version stays unchanged.
fn is_newer_bundle(
    current_pi: &Version,
    current_pi_web: Option<&Version>,
    current_overlay: Option<&str>,
    candidate_pi: &Version,
    candidate_pi_web: Option<&Version>,
    candidate_overlay: Option<&str>,
) -> bool {
    let current = RuntimeIdentity::new(
        current_pi.clone(),
        current_pi_web.cloned(),
        normalize_overlay_hash(current_overlay),
    );
    let candidate = RuntimeIdentity::new(
        candidate_pi.clone(),
        candidate_pi_web.cloned(),
        normalize_overlay_hash(candidate_overlay),
    );
    match compare_bundle_identity(&candidate, &current) {
        Ordering::Greater => return true,
        Ordering::Less => return false,
        Ordering::Equal => {}
    }
    match (
        current.overlay_hash.as_deref(),
        candidate.overlay_hash.as_deref(),
    ) {
        (Some(cur), Some(cand)) => cand != cur,
        (None, Some(_)) => true,
        _ => false,
    }
}

pub fn runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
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
    let mut manifest: RuntimeManifest = read_metadata(&dir.join(MANIFEST))?;
    if manifest.abi != ABI
        || manifest.target != target()
        || !stable(&manifest.version)
        || manifest.pi_web_version.as_ref().is_some_and(|v| !stable(v))
        || !valid_overlay_field(manifest.overlay_hash.as_deref())
    {
        return Err("The Pi runtime is incompatible with this desktop build.".into());
    }
    manifest.overlay_hash = normalize_overlay_hash(manifest.overlay_hash.as_deref());
    let pi: serde_json::Value = read_metadata(&dir.join(PI_PACKAGE))?;
    if pi["name"] != "@earendil-works/pi-coding-agent"
        || pi["version"].as_str() != Some(manifest.version.to_string().as_str())
        || !dir.join(LAUNCHER).is_file()
    {
        return Err("The Pi core in the archive does not match its manifest.".into());
    }
    Ok(manifest)
}

fn candidates_in_dir(root: &Path, current: &RuntimeIdentity) -> Vec<RuntimeCandidate> {
    let mut entries: Vec<RuntimeCandidate> = fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let dir_name = entry.file_name().to_str()?.to_string();
            let path = entry.path();
            if path.join(REJECTED).exists() {
                return None;
            }
            let manifest = validate_runtime(&path).ok()?;
            let identity = RuntimeIdentity::new(
                manifest.version,
                manifest.pi_web_version,
                manifest.overlay_hash,
            );
            let id = identity.bundle_id();
            // Accept both exact bundle_id dirs and legacy <pi> dirs for older caches.
            let matches_name = dir_name == id
                || (identity.pi_web_version.is_none()
                    && identity.overlay_hash.is_none()
                    && dir_name == identity.version.to_string());
            if !matches_name
                || !is_newer_bundle(
                    &current.version,
                    current.pi_web_version.as_ref(),
                    current.overlay_hash.as_deref(),
                    &identity.version,
                    identity.pi_web_version.as_ref(),
                    identity.overlay_hash.as_deref(),
                )
            {
                return None;
            }
            Some(RuntimeCandidate {
                identity,
                bundle_id: id,
                path,
            })
        })
        .collect();
    entries.sort_unstable_by(|left, right| {
        match compare_bundle_identity(&right.identity, &left.identity) {
            Ordering::Equal => right.bundle_id.cmp(&left.bundle_id),
            ord => ord,
        }
    });
    entries
}

pub fn candidates(app: &AppHandle, current: &RuntimeIdentity) -> Vec<RuntimeCandidate> {
    runtime_dir(app)
        .ok()
        .map(|root| candidates_in_dir(&root, current))
        .unwrap_or_default()
}

/// Remove inactive cached bundles that are strictly older than `active`
/// so repeated in-app updates do not accumulate hundreds of megabytes.
pub fn prune_older_bundles(root: &Path, active: &RuntimeIdentity) {
    let active_id = active.bundle_id();
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();
        if dir_name == active_id {
            continue;
        }
        let path = entry.path();
        if let Ok(manifest) = validate_runtime(&path) {
            let candidate = RuntimeIdentity::new(
                manifest.version,
                manifest.pi_web_version,
                manifest.overlay_hash,
            );
            if compare_bundle_identity(&candidate, active) == Ordering::Less {
                let _ = fs::remove_dir_all(&path);
            }
        }
    }
}

pub fn reject(path: &Path) -> io::Result<()> {
    File::create(path.join(REJECTED)).map(drop)
}

#[tauri::command]
pub fn pi_runtime_status(app: AppHandle, state: State<'_, RuntimeState>) -> RuntimeStatus {
    RuntimeStatus {
        version: state.identity.version.clone(),
        pi_web_version: state.identity.pi_web_version.clone(),
        overlay_hash: state.identity.overlay_hash.clone(),
        bundle_id: state.identity.bundle_id(),
        pending: candidates(&app, &state.identity)
            .into_iter()
            .next()
            .map(|candidate| candidate.bundle_id),
        configured: key().is_some(),
        recovered: state.recovered,
        can_restart: true,
    }
}

#[tauri::command]
pub fn pi_runtime_restart(app: AppHandle, state: State<'_, RuntimeState>) -> Result<(), String> {
    if candidates(&app, &state.identity).is_empty() {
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
                "dartbin.online"
                    | "gitee.com"
                    | "foruda.gitee.com"
                    | "github.com"
                    | "release-assets.githubusercontent.com"
                    | "objects.githubusercontent.com"
            )
        )
}

fn release_download_urls(release: &Release) -> Vec<reqwest::Url> {
    let mut urls = Vec::new();
    for candidate in std::iter::once(&release.url).chain(release.mirrors.iter()) {
        if allowed_download(candidate) && !urls.contains(candidate) {
            urls.push(candidate.clone());
        }
    }
    urls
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

#[derive(Debug, PartialEq, Eq)]
enum EndpointCheck<T> {
    Update(T),
    /// Primary endpoint answered authoritatively that `current` is already up to date.
    UpToDate,
    NotFound,
}

fn apply_endpoint_check<T>(
    last_error: &mut Option<String>,
    result: Result<EndpointCheck<T>, String>,
) -> Option<Result<Option<T>, String>> {
    match result {
        Ok(EndpointCheck::Update(update)) => Some(Ok(Some(update))),
        Ok(EndpointCheck::UpToDate) => Some(Ok(None)),
        Ok(EndpointCheck::NotFound) => None,
        Err(error) => {
            *last_error = Some(error);
            None
        }
    }
}

fn is_html_content_type(value: Option<&reqwest::header::HeaderValue>) -> bool {
    value
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("text/html")
        })
        .unwrap_or(false)
}

async fn release_from_endpoint(
    client: &reqwest::Client,
    endpoint: &str,
    current: &RuntimeIdentity,
) -> Result<EndpointCheck<Release>, String> {
    let url = format!("{endpoint}/manifest-{}.json", target());
    let mut response = client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(message)?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(EndpointCheck::NotFound);
    }
    response = response.error_for_status().map_err(message)?;
    // Static SPA hosts (e.g. Cloudflare Pages) serve 200 text/html for missing
    // JSON paths until runtime manifests are published there; treat as NotFound
    // so fallback endpoints work cleanly without surfacing a JSON parse error.
    if is_html_content_type(response.headers().get(reqwest::header::CONTENT_TYPE)) {
        return Ok(EndpointCheck::NotFound);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(message)? {
        if bytes.len() + chunk.len() > MAX_METADATA as usize {
            return Err("Pi runtime release manifest is too large.".into());
        }
        bytes.extend(&chunk);
    }
    let release: Release = serde_json::from_slice(&bytes).map_err(message)?;
    if !allowed_download(&release.url)
        || !stable(&release.version)
        || release.pi_web_version.as_ref().is_some_and(|v| !stable(v))
        || !valid_overlay_field(release.overlay_hash.as_deref())
    {
        return Err("Invalid Pi runtime release manifest.".into());
    }
    if is_newer_bundle(
        &current.version,
        current.pi_web_version.as_ref(),
        current.overlay_hash.as_deref(),
        &release.version,
        release.pi_web_version.as_ref(),
        release.overlay_hash.as_deref(),
    ) {
        Ok(EndpointCheck::Update(release))
    } else {
        Ok(EndpointCheck::UpToDate)
    }
}

async fn release(
    client: &reqwest::Client,
    current: &RuntimeIdentity,
) -> Result<Option<Release>, String> {
    let mut last_error = None;
    for endpoint in ENDPOINTS {
        if let Some(done) =
            apply_endpoint_check(&mut last_error, release_from_endpoint(client, endpoint, current).await)
        {
            return done;
        }
    }
    if let Some(error) = last_error {
        Err(error)
    } else {
        Ok(None)
    }
}

#[tauri::command]
pub async fn pi_runtime_check(state: State<'_, RuntimeState>) -> Result<Option<String>, String> {
    key().ok_or("This desktop build has no Pi runtime signing key.")?;
    Ok(release(&client()?, &state.identity)
        .await?
        .map(|update| update.identity().bundle_id()))
}

fn verify_sha256(file: &mut File, expected: &str) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};

    let normalized = expected.trim().to_ascii_lowercase();
    if normalized.len() != 64 || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid SHA-256 digest in Pi runtime manifest.".into());
    }
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(message)?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
    }
    file.seek(SeekFrom::Start(0)).map_err(message)?;
    let actual = format!("{:x}", hasher.finalize());
    if actual != normalized {
        return Err(format!(
            "Pi runtime SHA-256 mismatch (expected {normalized}, got {actual})."
        ));
    }
    Ok(())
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
    expected_sha256: Option<&str>,
    key: &str,
    root: &Path,
    current: &RuntimeIdentity,
    expected_bundle_id: Option<&str>,
) -> Result<String, String> {
    if archive.metadata().map_err(message)?.len() > MAX_ARCHIVE {
        return Err("Pi runtime archive is too large.".into());
    }
    if let Some(digest) = expected_sha256 {
        verify_sha256(&mut archive, digest)?;
    }
    verify(&mut archive, signature, key)?;
    let temp = tempfile::tempdir_in(root).map_err(message)?;
    unpack(archive, temp.path())?;
    let manifest = validate_runtime(temp.path())?;
    let identity = RuntimeIdentity::new(
        manifest.version,
        manifest.pi_web_version,
        manifest.overlay_hash,
    );
    let staged_id = identity.bundle_id();
    if expected_bundle_id.is_some_and(|expected| expected != staged_id)
        || !is_newer_bundle(
            &current.version,
            current.pi_web_version.as_ref(),
            current.overlay_hash.as_deref(),
            &identity.version,
            identity.pi_web_version.as_ref(),
            identity.overlay_hash.as_deref(),
        )
    {
        return Err("The signed runtime does not match the requested upgrade.".into());
    }
    let destination = root.join(&staged_id);
    if destination.exists() {
        if destination.join(REJECTED).is_file() {
            fs::remove_dir_all(&destination).map_err(message)?;
        } else {
            return Ok(staged_id);
        }
    }
    fs::rename(temp.path(), destination).map_err(message)?;
    Ok(staged_id)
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

async fn download_with_mirrors(
    client: &reqwest::Client,
    urls: &[reqwest::Url],
    root: &Path,
) -> Result<File, String> {
    let mut last_error = "No allowed Pi runtime download URL.".to_string();
    for url in urls {
        match download(client, url.clone(), root).await {
            Ok(file) => return Ok(file),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

#[tauri::command]
pub async fn pi_runtime_install(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    version: String,
) -> Result<String, String> {
    let key = key().ok_or("This desktop build has no Pi runtime signing key.")?;
    if state.installing.swap(true, AtomicOrdering::AcqRel) {
        return Err("A Pi runtime installation is already in progress.".into());
    }
    let _guard = InstallGuard(&state.installing);
    if let Some(pending) = candidates(&app, &state.identity).first() {
        return Ok(pending.bundle_id.clone());
    }
    let root = runtime_dir(&app)?;
    fs::create_dir_all(&root).map_err(message)?;
    let current = state.identity.clone();
    let client = client()?;
    let update = release(&client, &current)
        .await?
        .ok_or("No compatible runtime update is available.")?;
    let expected_id = update.identity().bundle_id();
    if version != expected_id {
        return Err("The published Pi runtime has changed. Check for updates again.".into());
    }
    let urls = release_download_urls(&update);
    let archive = download_with_mirrors(&client, &urls, &root).await?;
    tauri::async_runtime::spawn_blocking(move || {
        stage(
            archive,
            &update.signature,
            update.sha256.as_deref(),
            key,
            &root,
            &current,
            Some(&expected_id),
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

    fn write_fixture_bundle(
        root: &Path,
        dir_name: &str,
        pi: Version,
        pi_web: Option<Version>,
        overlay: Option<&str>,
        rejected: bool,
    ) -> PathBuf {
        let dir = root.join(dir_name);
        let package = dir.join(PI_PACKAGE);
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(dir.join(LAUNCHER), "// fixture").unwrap();
        fs::write(
            &package,
            format!(r#"{{"name":"@earendil-works/pi-coding-agent","version":"{pi}"}}"#),
        )
        .unwrap();
        let manifest = RuntimeManifest {
            abi: ABI,
            version: pi,
            pi_web_version: pi_web,
            overlay_hash: overlay.map(str::to_string),
            target: target(),
        };
        fs::write(dir.join(MANIFEST), serde_json::to_vec(&manifest).unwrap()).unwrap();
        if rejected {
            reject(&dir).unwrap();
        }
        dir
    }

    #[test]
    #[ignore = "downloads from the public update channel"]
    fn published_runtime_downloads_and_stages() {
        tauri::async_runtime::block_on(async {
            let client = client().unwrap();
            let current = bundled_identity();
            let update = release(&client, &current)
                .await
                .unwrap()
                .expect("published runtime");
            let expected_id = update.identity().bundle_id();
            let root = tempfile::tempdir().unwrap();
            let archive = download(&client, update.url, root.path()).await.unwrap();
            let staged_id = stage(
                archive,
                &update.signature,
                update.sha256.as_deref(),
                key().unwrap(),
                root.path(),
                &current,
                Some(&expected_id),
            )
            .unwrap();
            assert_eq!(staged_id, expected_id);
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
        let path = write_fixture_bundle(
            target_dir.path(),
            "ok",
            Version::new(1, 9, 0),
            Some(Version::new(0, 23, 0)),
            Some("0123456789abcdef"),
            false,
        );
        assert!(validate_runtime(&path).is_ok());

        let mut manifest: RuntimeManifest = read_metadata(&path.join(MANIFEST)).unwrap();
        manifest.version = Version::new(1, 8, 0);
        fs::write(path.join(MANIFEST), serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(&path).is_err());

        manifest.version = Version::new(1, 9, 0);
        manifest.overlay_hash = Some("../bad".into());
        fs::write(path.join(MANIFEST), serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(&path).is_err());

        manifest.overlay_hash = Some("0123456789abcdef".into());
        manifest.abi += 1;
        fs::write(path.join(MANIFEST), serde_json::to_vec(&manifest).unwrap()).unwrap();
        assert!(validate_runtime(&path).is_err());
    }

    #[test]
    fn candidates_and_pruning_support_pi_web_only_bundles_and_legacy_dirs() {
        let temp = tempfile::tempdir().unwrap();
        let bundled = RuntimeIdentity::new(Version::new(1, 10, 0), Some(Version::new(0, 22, 2)), None);
        let legacy_dir = write_fixture_bundle(
            temp.path(),
            "1.9.0",
            Version::new(1, 9, 0),
            None,
            None,
            false,
        );
        let web_only_id = bundle_id(
            &Version::new(1, 10, 0),
            Some(&Version::new(0, 23, 0)),
            Some("abcdef1234567890"),
        );
        write_fixture_bundle(
            temp.path(),
            &web_only_id,
            Version::new(1, 10, 0),
            Some(Version::new(0, 23, 0)),
            Some("abcdef1234567890"),
            false,
        );
        let rejected_id = bundle_id(
            &Version::new(1, 10, 0),
            Some(&Version::new(0, 24, 0)),
            Some("deadbeefdeadbeef"),
        );
        write_fixture_bundle(
            temp.path(),
            &rejected_id,
            Version::new(1, 10, 0),
            Some(Version::new(0, 24, 0)),
            Some("deadbeefdeadbeef"),
            true,
        );

        let found = candidates_in_dir(temp.path(), &bundled);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].bundle_id, web_only_id);
        assert_eq!(found[0].identity.pi_web_version, Some(Version::new(0, 23, 0)));

        prune_older_bundles(temp.path(), &found[0].identity);
        assert!(!legacy_dir.exists(), "older inactive bundle should be pruned");
        assert!(temp.path().join(&web_only_id).exists(), "active bundle must remain");
        assert!(temp.path().join(&rejected_id).exists(), "equal/newer rejected bundle is untouched");
    }

    #[test]
    fn allowed_download_and_mirror_dedup_enforce_https_hosts() {
        let legacy: Release = serde_json::from_str(
            r#"{
              "version": "1.10.1",
              "url": "https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v1/a.tar.gz",
              "mirrors": [
                "https://dartbin.online/dartbin-pi/runtime/v1/a.tar.gz",
                "https://gitee.com/nmdev2_admin/dart-bin-pi/releases/download/pi-runtime-v1/a.tar.gz",
                "https://evil.example/a.tar.gz",
                "http://dartbin.online/insecure.tar.gz",
                "https://dartbin.online/dartbin-pi/runtime/v1/a.tar.gz"
              ],
              "signature": "sig"
            }"#,
        )
        .unwrap();
        let urls = release_download_urls(&legacy);
        assert_eq!(urls.len(), 3);
        assert_eq!(urls[0].host_str(), Some("github.com"));
        assert_eq!(urls[1].host_str(), Some("dartbin.online"));
        assert_eq!(urls[2].host_str(), Some("gitee.com"));
        assert!(legacy.sha256.is_none());
        assert!(legacy.pi_web_version.is_none());
        assert_eq!(legacy.identity().bundle_id(), "1.10.1");
    }

    #[test]
    fn bundle_comparison_detects_pi_web_and_overlay_upgrades() {
        let pi = Version::new(1, 10, 0);
        let pi_next = Version::new(1, 11, 0);
        let web = Version::new(0, 22, 2);
        let web_next = Version::new(0, 23, 0);

        assert!(is_newer_bundle(&pi, Some(&web), Some("aaaa"), &pi_next, Some(&web), Some("aaaa")));
        assert!(!is_newer_bundle(&pi_next, Some(&web), Some("aaaa"), &pi, Some(&web_next), Some("bbbb")));
        assert!(is_newer_bundle(&pi, Some(&web), Some("aaaa"), &pi, Some(&web_next), Some("aaaa")));
        assert!(!is_newer_bundle(&pi, Some(&web_next), Some("aaaa"), &pi, Some(&web), Some("bbbb")));
        assert!(is_newer_bundle(&pi, Some(&web), Some("aaaa"), &pi, Some(&web), Some("bbbb")));
        assert!(is_newer_bundle(&pi, Some(&web), None, &pi, Some(&web), Some("bbbb")));
        assert!(!is_newer_bundle(&pi, Some(&web), Some("aaaa"), &pi, Some(&web), Some("aaaa")));
        assert!(is_newer_bundle(&pi, None, None, &pi, Some(&web), None));
    }

    #[test]
    fn parse_bundled_identity_reads_optional_overlay_hash() {
        let with_hash = parse_bundled_identity(
            r#"{
              "schemaVersion": 1,
              "appVersion": "0.1.4",
              "overlayHash": "18D92932C26F20A0",
              "components": [
                { "id": "pi", "version": "1.10.0" },
                { "id": "pi-web", "version": "0.23.0" }
              ]
            }"#,
        );
        assert_eq!(with_hash.version, Version::new(1, 10, 0));
        assert_eq!(with_hash.pi_web_version, Some(Version::new(0, 23, 0)));
        assert_eq!(with_hash.overlay_hash.as_deref(), Some("18d92932c26f20a0"));
        assert!(!is_newer_bundle(
            &with_hash.version,
            with_hash.pi_web_version.as_ref(),
            with_hash.overlay_hash.as_deref(),
            &Version::new(1, 10, 0),
            Some(&Version::new(0, 23, 0)),
            Some("18d92932c26f20a0"),
        ));
        assert!(is_newer_bundle(
            &with_hash.version,
            with_hash.pi_web_version.as_ref(),
            with_hash.overlay_hash.as_deref(),
            &Version::new(1, 10, 0),
            Some(&Version::new(0, 23, 0)),
            Some("ffffffffffffffff"),
        ));

        let legacy = parse_bundled_identity(
            r#"{
              "schemaVersion": 1,
              "appVersion": "0.1.4",
              "components": [
                { "id": "pi", "version": "1.10.0" },
                { "id": "pi-web", "version": "0.23.0" }
              ]
            }"#,
        );
        assert!(legacy.overlay_hash.is_none());
    }

    #[test]
    fn apply_endpoint_check_stops_on_up_to_date_and_falls_back_on_error_or_404() {
        let mut last_error = None;
        assert_eq!(
            apply_endpoint_check::<&str>(&mut last_error, Ok(EndpointCheck::UpToDate)),
            Some(Ok(None)),
        );
        assert!(last_error.is_none());

        assert_eq!(
            apply_endpoint_check::<&str>(&mut last_error, Ok(EndpointCheck::NotFound)),
            None,
        );
        assert_eq!(
            apply_endpoint_check::<&str>(&mut last_error, Ok(EndpointCheck::Update("1.10.1"))),
            Some(Ok(Some("1.10.1"))),
        );

        let mut err_state = None;
        assert_eq!(
            apply_endpoint_check::<&str>(&mut err_state, Err("primary down".into())),
            None,
        );
        assert_eq!(err_state.as_deref(), Some("primary down"));
        assert_eq!(
            apply_endpoint_check::<&str>(&mut err_state, Ok(EndpointCheck::Update("1.10.1"))),
            Some(Ok(Some("1.10.1"))),
        );
    }

    #[test]
    fn is_html_content_type_detects_spa_fallback_pages() {
        use reqwest::header::HeaderValue;

        assert!(is_html_content_type(Some(&HeaderValue::from_static(
            "text/html; charset=utf-8"
        ))));
        assert!(is_html_content_type(Some(&HeaderValue::from_static(
            "TEXT/HTML"
        ))));
        assert!(!is_html_content_type(Some(&HeaderValue::from_static(
            "application/json; charset=utf-8"
        ))));
        assert!(!is_html_content_type(Some(&HeaderValue::from_static(
            "text/plain"
        ))));
        assert!(!is_html_content_type(None));
    }

    #[test]
    fn verify_sha256_accepts_match_and_rejects_mismatch() {
        let mut tmp = tempfile::tempfile().unwrap();
        tmp.write_all(b"dartbin-runtime").unwrap();
        use std::io::{Seek, SeekFrom};
        tmp.seek(SeekFrom::Start(0)).unwrap();
        let expected = format!("{:x}", Sha256::digest(b"dartbin-runtime"));
        assert!(verify_sha256(&mut tmp, &expected).is_ok());
        assert!(verify_sha256(&mut tmp, &"0".repeat(64)).is_err());
        assert!(verify_sha256(&mut tmp, "not-a-hash").is_err());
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
        let current = bundled_identity();
        let staged_id = stage(
            File::open(&archive).unwrap(),
            &signature,
            None,
            &key,
            target.path(),
            &current,
            None,
        )
        .unwrap();
        let installed = target.path().join(&staged_id);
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
            None,
            &key,
            target.path(),
            &current,
            None,
        )
        .unwrap_err();
        assert!(error.to_ascii_lowercase().contains("signature"), "{error}");
    }
}
