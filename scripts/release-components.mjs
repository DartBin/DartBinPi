import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));

// The desktop app id is our own release line. Its releases live on Gitee plus
// the signed manifest on dartbin.online, so nothing here looks it up on GitHub.
export const componentRepositories = {
  "pi-agent-desktop": "DartBin/DartBinPi",
  pi: "earendil-works/pi",
  "pi-web": "agegr/pi-web",
};

export function normalizeVersion(value) {
  const normalized = String(value).trim().replace(/^v/i, "");
  if (!/^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error(`Invalid release version: ${value}`);
  }
  return normalized;
}

function versionParts(value) {
  const normalized = normalizeVersion(value);
  const [withoutBuild] = normalized.split("+");
  const [core, prerelease = ""] = withoutBuild.split("-");
  const numbers = core.split(".").map(Number);
  while (numbers.length < 3) numbers.push(0);
  return { normalized, numbers, prerelease: prerelease ? prerelease.split(".") : [] };
}

export function compareVersions(left, right) {
  const a = versionParts(left);
  const b = versionParts(right);
  for (let index = 0; index < 3; index++) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index++) {
    const l = a.prerelease[index];
    const r = b.prerelease[index];
    if (l === undefined) return -1;
    if (r === undefined) return 1;
    if (l === r) continue;
    const lNumeric = /^\d+$/.test(l);
    const rNumeric = /^\d+$/.test(r);
    if (lNumeric && rNumeric) return Number(l) < Number(r) ? -1 : 1;
    if (lNumeric !== rNumeric) return lNumeric ? -1 : 1;
    return l < r ? -1 : 1;
  }
  return 0;
}

export function nextPatchVersion(value) {
  const { numbers } = versionParts(value);
  return `${numbers[0]}.${numbers[1]}.${numbers[2] + 1}`;
}

/**
 * Choose the desktop version for the next release. A version that already has
 * a GitHub Release (stable or prerelease) must never be reused, while a local
 * version that has not been released yet stays as-is so repeated component
 * syncs do not skip a patch number.
 */
export function nextDesktopVersion(current, releasedVersions) {
  const normalizedCurrent = normalizeVersion(current);
  const released = (releasedVersions ?? []).map(normalizeVersion);
  if (!released.some((version) => compareVersions(version, normalizedCurrent) === 0)) {
    return normalizedCurrent;
  }
  const newest = released.reduce(
    (highest, version) => (compareVersions(version, highest) > 0 ? version : highest),
    normalizedCurrent,
  );
  return nextPatchVersion(newest);
}

/**
 * A component can be intentionally kept behind its upstream release only when
 * the exact bundled version and a human-readable reason are committed.
 * This keeps release verification strict by default while making fork pins
 * visible and reviewable.
 */
export function isReleasePinValid(pin, localVersion) {
  if (!pin || typeof pin !== "object" || Array.isArray(pin)) return false;
  if (typeof pin.version !== "string" || typeof pin.reason !== "string" || !pin.reason.trim()) return false;
  return normalizeVersion(pin.version) === normalizeVersion(localVersion);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function readLocalComponentVersions(appDir = rootDir) {
  const [desktopPackage, appPackage, piPackage, cargoManifest] = await Promise.all([
    readJson(join(rootDir, "src-tauri", "pi-agent-desktop-package.json")),
    readJson(join(appDir, "package.json")),
    readJson(join(appDir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json")),
    readFile(join(rootDir, "src-tauri", "Cargo.toml"), "utf8"),
  ]);
  const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargoManifest)?.[1];
  const versions = {
    "pi-agent-desktop": normalizeVersion(desktopPackage.version),
    pi: normalizeVersion(piPackage.version),
    "pi-web": normalizeVersion(appPackage.version),
  };
  if (cargoVersion !== versions["pi-agent-desktop"]) {
    throw new Error(`Cargo version ${cargoVersion ?? "missing"} does not match pi-agent-desktop ${versions["pi-agent-desktop"]}.`);
  }
  return versions;
}

export async function fetchLatestRelease(repository, options = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "pi-agent-desktop-release-automation",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await (options.fetcher ?? fetch)(
    `https://api.github.com/repos/${repository}/releases/latest`,
    { headers },
  );
  if (response.status === 404 && options.allowMissing) return null;
  if (!response.ok) throw new Error(`${repository} release request failed with HTTP ${response.status}.`);
  const release = await response.json();
  if (typeof release.tag_name !== "string" || typeof release.html_url !== "string") {
    throw new Error(`${repository} returned an invalid release payload.`);
  }
  return {
    version: normalizeVersion(release.tag_name),
    tag: release.tag_name,
    url: release.html_url,
  };
}

/** Every published release, including prereleases, newest first as returned by GitHub. */
export async function fetchRecentReleases(repository, options = {}) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "pi-agent-desktop-release-automation",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await (options.fetcher ?? fetch)(
    `https://api.github.com/repos/${repository}/releases?per_page=100`,
    { headers },
  );
  if (response.status === 404 && options.allowMissing) return [];
  if (!response.ok) throw new Error(`${repository} release list request failed with HTTP ${response.status}.`);
  const releases = await response.json();
  if (!Array.isArray(releases)) {
    throw new Error(`${repository} returned an invalid release list payload.`);
  }
  return releases.flatMap((release) => {
    if (!release || release.draft === true || typeof release.tag_name !== "string") return [];
    try {
      return [{
        version: normalizeVersion(release.tag_name),
        tag: release.tag_name,
        prerelease: release.prerelease === true,
        url: typeof release.html_url === "string" ? release.html_url : "",
      }];
    } catch {
      // A non-version tag is not one of this repository's release versions.
      return [];
    }
  });
}

/**
 * Latest published releases of the two bundled upstream components.
 *
 * The desktop app is excluded on purpose: it is our own release line, published
 * through Gitee and the signed manifest, and no remote repository can be ahead
 * of the version we are about to build.
 */
export async function readRemoteComponentVersions() {
  const [pi, piWeb] = await Promise.all([
    fetchLatestRelease(componentRepositories.pi),
    fetchLatestRelease(componentRepositories["pi-web"]),
  ]);
  return { pi, "pi-web": piWeb };
}

export function isIgnoredOsMetadataFile(name) {
  return name === ".DS_Store" || name.startsWith("._") || name === "Thumbs.db" || name === "desktop.ini";
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function computeOverlayHash(baseDir = rootDir) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name))) {
      if (isIgnoredOsMetadataFile(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        hash.update(relative(baseDir, full).replace(/\\/g, "/"));
        hash.update("\0");
        hash.update(readFileSync(full));
        hash.update("\0");
      }
    }
  };
  walk(join(baseDir, "layer"));
  return hash.digest("hex").slice(0, 16);
}

/**
 * Default server-bundle download order mirrors `src-tauri/src/pi_runtime.rs`:
 * serve `dartbin.online` first (fast direct access in China) and fall back to
 * GitHub Releases plus any extra configured mirrors, deduplicated.
 */
export function buildRuntimeDownloadTargets({ abi = 1, archiveName, primaryUrl, mirrorUrls = [] }) {
  const defaultPrimary = `https://dartbin.online/dartbin-pi/runtime/v${abi}/${archiveName}`;
  const defaultGithub = `https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v${abi}/${archiveName}`;
  const url = (primaryUrl ?? "").trim() || defaultPrimary;
  const candidates = [...mirrorUrls, defaultPrimary, defaultGithub];
  const seen = new Set([url]);
  const mirrors = [];
  for (const candidate of candidates) {
    const trimmed = String(candidate).trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    mirrors.push(trimmed);
  }
  return { url, mirrors };
}

export function createComponentManifest(versions, repositories = componentRepositories, options = {}) {
  const manifest = {
    schemaVersion: 1,
    appVersion: versions["pi-agent-desktop"],
    components: ["pi-agent-desktop", "pi", "pi-web"].map((id) => ({
      id,
      repository: repositories[id],
      version: versions[id],
    })),
  };
  if (typeof options.overlayHash === "string" && options.overlayHash.trim()) {
    manifest.overlayHash = options.overlayHash.trim().toLowerCase();
  }
  return manifest;
}
