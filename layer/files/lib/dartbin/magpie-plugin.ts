import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { userHome } from "../user-home";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { invalidateModelRuntimeWithExtensions } from "../model-runtime";
import { invalidateModelsCache } from "../models-cache";
import { buildModelsListUrl, parseDiscoveredModels } from "../model-discovery";
import { errorMessage } from "../errors";
import { isRecord } from "../is-record";
import { sliceText } from "../text-cut";
import { buildDiscoveryRequestHeaders, mergeDiscoveredModelsIntoProvider } from "./provider-model-refresh";

const execFileAsync = promisify(execFile);

export const DEFAULT_MAGPIE_GATEWAY_URL = "http://127.0.0.1:3425/v1";
export const MAGPIE_RELEASES_API_URL = "https://api.github.com/repos/yetone/magpie-releases/releases/latest";
export const MAGPIE_RELEASES_WEB_URL = "https://github.com/yetone/magpie-releases/releases/latest";
export const MAGPIE_HOMEPAGE_URL = "https://github.com/yetone/magpie";
export const DEFAULT_MAGPIE_MIRROR_MANIFEST_URL = "https://dartbin.online/dartbin-pi/magpie-mirror.json";
export const DEFAULT_MAGPIE_GITHUB_MIRRORS = [
  "https://gh-proxy.org/",
  "https://gh-proxy.com/",
] as const;

const MAGPIE_MIN_BINARY_BYTES = 100 * 1024;
const MAGPIE_MAX_BINARY_BYTES = 500 * 1024 * 1024;
const MAGPIE_DOWNLOAD_CONNECT_TIMEOUT_MS = 15_000;
const MAGPIE_DOWNLOAD_STALL_TIMEOUT_MS = 25_000;
const MAGPIE_DOWNLOAD_MAX_TOTAL_MS = 300_000;

export type MagpieTaskStage =
  | "idle"
  | "checking"
  | "downloading"
  | "verifying"
  | "installing"
  | "starting-gateway"
  | "completed"
  | "failed"
  | "cancelled";

export type MagpieTaskAction = "install" | "upgrade" | "import-local";

export interface MagpieTaskSnapshot {
  id: string | null;
  action: MagpieTaskAction | null;
  stage: MagpieTaskStage;
  running: boolean;
  message: string | null;
  error: string | null;
  sourceLabel: string | null;
  downloadedBytes: number;
  totalBytes: number;
  bytesPerSec: number;
  version: string | null;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
}

export interface MagpieDownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  bytesPerSec: number;
}

interface MagpieMirrorAsset {
  url: string;
  sha256: string;
  size: number | null;
}

function logMagpie(message: string): void {
  console.error(`[DartBin Pi][magpie] ${message}`);
}

function isValidSha256Hex(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim());
}

function isCancelError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; message?: string; code?: string };
  if (e.name === "MagpieTaskCancelledError" || e.code === "MAGPIE_CANCELLED") return true;
  return false;
}

function createCancelledError(): Error {
  const err = new Error("已取消安装任务");
  err.name = "MagpieTaskCancelledError";
  (err as NodeJS.ErrnoException).code = "MAGPIE_CANCELLED";
  return err;
}

export function resolveMagpieGithubMirrors(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw = env.DARTBIN_MAGPIE_GITHUB_MIRRORS;
  if (raw === undefined) return [...DEFAULT_MAGPIE_GITHUB_MIRRORS];
  const trimmed = raw.trim();
  if (!trimmed || /^(?:none|off|false|0)$/i.test(trimmed)) return [];
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => /^https?:\/\//i.test(entry))
    .map((entry) => (entry.endsWith("/") ? entry : `${entry}/`));
}

export function buildMirrorCandidateUrls(
  assetUrl: string,
  assetSha256: string | null | undefined,
  mirrorPrefixes: readonly string[] = resolveMagpieGithubMirrors(),
): Array<{ label: string; url: string }> {
  if (!assetUrl.startsWith("https://github.com/yetone/magpie-releases/releases/download/")) {
    return [];
  }
  // Never route a binary download through a third-party proxy without a pinned SHA-256.
  if (!isValidSha256Hex(assetSha256)) {
    return [];
  }
  const out: Array<{ label: string; url: string }> = [];
  for (const prefix of mirrorPrefixes) {
    const normalized = prefix.trim();
    if (!/^https?:\/\//i.test(normalized)) continue;
    const base = normalized.endsWith("/") ? normalized : `${normalized}/`;
    let host = base;
    try {
      host = new URL(base).host;
    } catch {
      // Keep raw prefix as fallback label.
    }
    out.push({ label: `${host} 镜像`, url: `${base}${assetUrl}` });
  }
  return out;
}

export function parseOfficialMirrorManifest(
  payload: unknown,
  assetName: string | null,
): { version: string | null; asset: MagpieMirrorAsset | null } {
  if (!isRecord(payload)) return { version: null, asset: null };
  const rawVersion = typeof payload.version === "string" ? payload.version.trim() : "";
  const version = rawVersion ? (parseMagpieVersionOutput(rawVersion) ?? rawVersion.replace(/^v/i, "")) : null;
  if (!assetName || !isRecord(payload.assets)) {
    return { version, asset: null };
  }
  const rawAsset = payload.assets[assetName];
  if (!isRecord(rawAsset)) return { version, asset: null };
  const url = typeof rawAsset.url === "string" ? rawAsset.url.trim() : "";
  const sha256 = typeof rawAsset.sha256 === "string" ? rawAsset.sha256.trim().toLowerCase() : "";
  if (!/^https:\/\//i.test(url) || !isValidSha256Hex(sha256)) {
    return { version, asset: null };
  }
  const size = typeof rawAsset.size === "number" && Number.isFinite(rawAsset.size) && rawAsset.size > 0
    ? rawAsset.size
    : null;
  return { version, asset: { url, sha256, size } };
}

function getExpectedAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const osToken = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : platform === "linux" ? "linux" : null;
  const archToken = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!osToken || !archToken) return null;
  return platform === "win32"
    ? `magpie-cli-${osToken}-${archToken}.exe`
    : `magpie-cli-${osToken}-${archToken}`;
}

const PAUSED_STATE_FILENAME = ".dartbin-magpie-paused.json";
const EXTENSION_FILENAME = "magpie.ts";
const EXTENSION_DISABLED_FILENAME = "magpie.ts.disabled";

export type MagpieInstallMethod = "script" | "homebrew" | "scoop" | "nix" | "app-bundle" | "unknown";
export type MagpieConflictKind = "duplicate-magpie-package" | "broken-package-path";

export interface MagpieConflictItem {
  source: string;
  kind: MagpieConflictKind;
  reason: string;
}

export interface MagpiePluginStatus {
  binaryInstalled: boolean;
  binaryPath: string | null;
  installedVersion: string | null;
  installMethod: MagpieInstallMethod;
  wiredInModels: boolean;
  paused: boolean;
  extensionPresent: boolean;
  extensionPaused: boolean;
  sessionAffinityEnabled: boolean;
  gatewayUrl: string;
  gatewayWebUrl: string;
  gatewayOnline: boolean;
  configuredModelCount: number;
  liveModelCount: number | null;
  sampleModels: string[];
  defaultProvider: string | null;
  defaultModel: string | null;
  conflicts: MagpieConflictItem[];
}

export interface MagpieReleaseCheck {
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string;
  assetName: string | null;
  assetUrl: string | null;
  assetSha256: string | null;
  publishedAt: string | null;
  error?: string;
}

interface PausedMagpieSnapshot {
  savedAt: string;
  providerConfig?: Record<string, unknown>;
  previousDefaultProvider?: string;
  previousDefaultModel?: string;
}

export function parseMagpieVersionOutput(output: string): string | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  const named = trimmed.match(/\bmagpie\s+v?(\d+\.\d+\.\d+(?:\.\d+)?)\b/i);
  if (named?.[1]) return named[1];
  const plain = trimmed.match(/\bv?(\d+\.\d+\.\d+(?:\.\d+)?)\b/);
  return plain?.[1] ?? null;
}

export function compareMagpieVersions(a: string, b: string): number {
  const clean = (v: string) =>
    v
      .trim()
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const na = pa[i] ?? 0;
    const nb = pb[i] ?? 0;
    if (na > nb) return 1;
    if (na < nb) return -1;
  }
  return 0;
}

export function classifyMagpieInstallMethod(binaryPath: string | null): MagpieInstallMethod {
  if (!binaryPath) return "unknown";
  const normalized = binaryPath.replace(/\\/g, "/").toLowerCase();
  if (normalized.includes("/nix/store/") || normalized.includes(".nix-profile/")) return "nix";
  if (normalized.includes("/homebrew/") || normalized.includes("/cellar/") || normalized.startsWith("/usr/local/cellar/")) {
    return "homebrew";
  }
  if (normalized.includes("/scoop/")) return "scoop";
  if (normalized.includes(".app/contents/macos/")) return "app-bundle";
  return "script";
}

export function gatewayWebUrlFromApiUrl(gatewayApiUrl: string): string {
  const trimmed = gatewayApiUrl.trim() || DEFAULT_MAGPIE_GATEWAY_URL;
  return trimmed.replace(/\/v1\/?$/i, "");
}

function candidateMagpiePaths(
  platform: NodeJS.Platform = process.platform,
  home: string = userHome(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const override = env.MAGPIE_BIN?.trim();
  const exe = platform === "win32" ? "magpie.exe" : "magpie";
  const list: string[] = [];
  if (override) list.push(override);

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    list.push(
      join(localAppData, "Programs", "magpie", "magpie.exe"),
      join(localAppData, "magpie", "magpie.exe"),
      join(home, ".local", "bin", "magpie.exe"),
      join(home, "scoop", "shims", "magpie.exe"),
    );
  } else {
    list.push(
      join(home, ".local", "bin", "magpie"),
      "/opt/homebrew/bin/magpie",
      "/usr/local/bin/magpie",
    );
    if (platform === "darwin") {
      list.push(
        "/Applications/magpie.app/Contents/MacOS/magpie",
        join(home, "Applications", "magpie.app", "Contents/MacOS/magpie"),
      );
    }
  }

  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir.trim()) continue;
    list.push(join(dir.trim(), exe));
  }
  return [...new Set(list)];
}

export function findMagpieBinary(
  platform: NodeJS.Platform = process.platform,
  home: string = userHome(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const candidate of candidateMagpiePaths(platform, home, env)) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable directories on PATH.
    }
  }
  return null;
}

export async function readMagpieBinaryVersion(binaryPath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      timeout: 4500,
      encoding: "utf8",
      windowsHide: true,
    });
    return parseMagpieVersionOutput(`${stdout}\n${stderr}`);
  } catch {
    return null;
  }
}

function readJsonObjectSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.dartbin-${process.pid}-${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function extractPackageSource(entry: unknown): string | null {
  if (typeof entry === "string" && entry.trim()) return entry.trim();
  if (isRecord(entry) && typeof entry.source === "string" && entry.source.trim()) {
    return entry.source.trim();
  }
  return null;
}

export function isThirdPartyMagpiePackageSource(source: string): boolean {
  const s = source.trim().toLowerCase();
  return /(?:^|:|\/)(?:pi-magpie|magpie-pi)(?:@|$)/.test(s);
}

function looksLikeLocalFilesystemPackageSource(source: string): boolean {
  const s = source.trim();
  if (!s) return false;
  if (/^(?:npm|git|https?|ssh):/i.test(s)) return false;
  if (s.startsWith("./") || s.startsWith("../") || s.startsWith("/") || s.startsWith("~/")) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  return false;
}

export function detectMagpieConflicts(agentDir: string = getAgentDir()): MagpieConflictItem[] {
  const settingsPath = join(agentDir, "settings.json");
  const settings = readJsonObjectSafe(settingsPath);
  if (!settings || !Array.isArray(settings.packages)) return [];

  const conflicts: MagpieConflictItem[] = [];
  for (const entry of settings.packages) {
    const source = extractPackageSource(entry);
    if (!source) continue;
    if (isThirdPartyMagpiePackageSource(source)) {
      conflicts.push({
        source,
        kind: "duplicate-magpie-package",
        reason: "与 Magpie 官方原生引擎（providers.magpie + extensions/magpie.ts）同名抢注冲突",
      });
      continue;
    }
    if (looksLikeLocalFilesystemPackageSource(source)) {
      const expanded = source.startsWith("~/") ? join(userHome(), source.slice(2)) : source;
      const absPath = isAbsolute(expanded) ? expanded : resolve(agentDir, expanded);
      if (!existsSync(absPath)) {
        conflicts.push({
          source,
          kind: "broken-package-path",
          reason: "旧版本残留的失效本地插件路径（目标文件已不存在）",
        });
      }
    }
  }
  return conflicts;
}

export async function cleanMagpieConflicts(options: {
  cwd?: string;
  agentDir?: string;
} = {}): Promise<{ cleanedCount: number; cleanedSources: string[] }> {
  const agentDir = options.agentDir ?? getAgentDir();
  const cwd = options.cwd || userHome();
  const conflicts = detectMagpieConflicts(agentDir);
  if (conflicts.length === 0) {
    return { cleanedCount: 0, cleanedSources: [] };
  }

  const cleanedSources: string[] = [];
  // First try DefaultPackageManager removal for any npm/git third-party conflicting packages.
  for (const item of conflicts) {
    if (item.kind === "duplicate-magpie-package") {
      try {
        const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
        const pm = new DefaultPackageManager({ cwd, agentDir, settingsManager });
        await pm.removeAndPersist(item.source, { local: false });
        cleanedSources.push(item.source);
      } catch {
        // Fall through to direct settings.json surgical cleanup below.
      }
    }
  }

  const settingsPath = join(agentDir, "settings.json");
  const settings = readJsonObjectSafe(settingsPath);
  if (settings && Array.isArray(settings.packages)) {
    const removeSet = new Set(conflicts.map((c) => c.source));
    const nextPackages = settings.packages.filter((entry) => {
      const source = extractPackageSource(entry);
      if (source && removeSet.has(source)) {
        if (!cleanedSources.includes(source)) cleanedSources.push(source);
        return false;
      }
      return true;
    });
    if (nextPackages.length !== settings.packages.length) {
      const nextSettings: Record<string, unknown> = { ...settings };
      if (nextPackages.length > 0) {
        nextSettings.packages = nextPackages;
      } else {
        delete nextSettings.packages;
      }
      writeJsonAtomic(settingsPath, nextSettings);
    }
  }

  invalidateModelRuntimeWithExtensions();
  return {
    cleanedCount: cleanedSources.length,
    cleanedSources,
  };
}

async function probeMagpieGatewayModels(
  gatewayUrl: string,
  apiKey: string | undefined,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = 2200,
): Promise<{ online: boolean; models: ReturnType<typeof parseDiscoveredModels> }> {
  let listUrl: string;
  try {
    listUrl = buildModelsListUrl(gatewayUrl, "openai-completions").toString();
  } catch {
    return { online: false, models: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const token = apiKey && !apiKey.startsWith("$") ? apiKey : "magpie-pi";
    const headers = buildDiscoveryRequestHeaders("openai-completions", token, {});
    const res = await fetchImpl(listUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
      cache: "no-store",
    });
    if (!res.ok) {
      return { online: false, models: [] };
    }
    const payload: unknown = await res.json();
    const models = parseDiscoveredModels(payload);
    return { online: true, models };
  } catch {
    return { online: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

export async function inspectMagpieStatus(options: {
  agentDir?: string;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  binaryVersionReader?: (bin: string) => Promise<string | null>;
} = {}): Promise<MagpiePluginStatus> {
  const agentDir = options.agentDir ?? getAgentDir();
  const binaryPath = findMagpieBinary(options.platform, options.home, options.env);
  const versionReader = options.binaryVersionReader ?? readMagpieBinaryVersion;
  const installedVersion = binaryPath ? await versionReader(binaryPath) : null;
  const installMethod = classifyMagpieInstallMethod(binaryPath);

  const modelsJson = readJsonObjectSafe(join(agentDir, "models.json"));
  const providers = isRecord(modelsJson?.providers) ? modelsJson!.providers : {};
  const magpieProvider = isRecord(providers.magpie) ? providers.magpie : null;

  const pausedSnapshot = readJsonObjectSafe(join(agentDir, PAUSED_STATE_FILENAME));
  const pausedProvider = isRecord(pausedSnapshot?.providerConfig) ? pausedSnapshot!.providerConfig : null;

  const settingsJson = readJsonObjectSafe(join(agentDir, "settings.json"));
  const defaultProvider = typeof settingsJson?.defaultProvider === "string" ? settingsJson.defaultProvider : null;
  const defaultModel = typeof settingsJson?.defaultModel === "string" ? settingsJson.defaultModel : null;

  const extDir = join(agentDir, "extensions");
  const extensionPresent = existsSync(join(extDir, EXTENSION_FILENAME));
  const extensionPaused = !extensionPresent && existsSync(join(extDir, EXTENSION_DISABLED_FILENAME));

  const activeOrPausedProvider = magpieProvider ?? pausedProvider;
  const gatewayUrl =
    (typeof activeOrPausedProvider?.baseUrl === "string" && activeOrPausedProvider.baseUrl.trim()) ||
    DEFAULT_MAGPIE_GATEWAY_URL;
  const apiKey =
    typeof activeOrPausedProvider?.apiKey === "string" ? activeOrPausedProvider.apiKey : "magpie-pi";

  const rawModels = Array.isArray(magpieProvider?.models) ? magpieProvider!.models : [];
  const sampleModels = rawModels
    .map((m) => (isRecord(m) && typeof m.id === "string" ? m.id.trim() : ""))
    .filter(Boolean)
    .slice(0, 8);

  const compat = isRecord(magpieProvider?.compat) ? magpieProvider!.compat : null;
  const sessionAffinityEnabled = compat?.sendSessionAffinityHeaders === true;

  const gatewayProbe = await probeMagpieGatewayModels(gatewayUrl, apiKey, options.fetchImpl);
  const conflicts = detectMagpieConflicts(agentDir);

  return {
    binaryInstalled: Boolean(binaryPath),
    binaryPath,
    installedVersion,
    installMethod,
    wiredInModels: Boolean(magpieProvider),
    paused: !magpieProvider && (Boolean(pausedSnapshot) || extensionPaused),
    extensionPresent,
    extensionPaused,
    sessionAffinityEnabled,
    gatewayUrl,
    gatewayWebUrl: gatewayWebUrlFromApiUrl(gatewayUrl),
    gatewayOnline: gatewayProbe.online,
    configuredModelCount: rawModels.length,
    liveModelCount: gatewayProbe.online ? gatewayProbe.models.length : null,
    sampleModels,
    defaultProvider,
    defaultModel,
    conflicts,
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function pickMagpieReleaseAsset(
  releasePayload: Record<string, unknown>,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { assetName: string | null; assetUrl: string | null; assetSha256: string | null } {
  const assets = Array.isArray(releasePayload.assets) ? releasePayload.assets : [];
  const body = typeof releasePayload.body === "string" ? releasePayload.body : "";

  const osToken = platform === "darwin" ? "darwin" : platform === "win32" ? "windows" : platform === "linux" ? "linux" : null;
  const archToken = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!osToken || !archToken) {
    return { assetName: null, assetUrl: null, assetSha256: null };
  }

  const preferredNames =
    platform === "win32"
      ? [
          `magpie-cli-${osToken}-${archToken}.exe`,
          `magpie-${osToken}-${archToken}.exe`,
        ]
      : [
          `magpie-cli-${osToken}-${archToken}`,
          `magpie-${osToken}-${archToken}`,
        ];

  let chosen: Record<string, unknown> | null = null;
  for (const name of preferredNames) {
    const hit = assets.find((item) => isRecord(item) && item.name === name);
    if (isRecord(hit)) {
      chosen = hit;
      break;
    }
  }

  if (!chosen) {
    return { assetName: null, assetUrl: null, assetSha256: null };
  }

  const assetName = typeof chosen.name === "string" ? chosen.name : null;
  const assetUrl = typeof chosen.browser_download_url === "string" ? chosen.browser_download_url : null;

  let assetSha256: string | null = null;
  if (typeof chosen.digest === "string") {
    const m = chosen.digest.match(/^sha256:([0-9a-f]{64})$/i);
    if (m?.[1]) assetSha256 = m[1].toLowerCase();
  }
  if (!assetSha256 && assetName && body) {
    const re = new RegExp(`${escapeRegExp(assetName)}[\\s\\S]{0,180}?sha256:([0-9a-f]{64})`, "i");
    const m = body.match(re);
    if (m?.[1]) assetSha256 = m[1].toLowerCase();
  }

  return { assetName, assetUrl, assetSha256 };
}

function extractTagFromReleaseLocation(location: string | null): string | null {
  if (!location) return null;
  const m = location.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]).trim() || null;
  } catch {
    return m[1].trim() || null;
  }
}

function parseSha256SumsManifest(manifestText: string, tagName: string): Array<Record<string, unknown>> {
  const assets: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const encodedTag = encodeURIComponent(tagName);
  for (const rawLine of manifestText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
    if (!match?.[1] || !match[2]) continue;
    const sha256 = match[1].toLowerCase();
    const fileName = match[2].trim().replace(/^\.\//, "");
    if (!fileName || fileName.includes("/") || seen.has(fileName)) continue;
    seen.add(fileName);
    assets.push({
      name: fileName,
      browser_download_url: `https://github.com/yetone/magpie-releases/releases/download/${encodedTag}/${encodeURIComponent(fileName)}`,
      digest: `sha256:${sha256}`,
    });
  }
  return assets;
}

function parseExpandedAssetsHtml(html: string, tagName: string): Array<Record<string, unknown>> {
  const assets: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const re = /href="(?:https:\/\/github\.com)?\/yetone\/magpie-releases\/releases\/download\/([^/"?#]+)\/([^"?#]+)"/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const rawTag = match[1] ?? tagName;
    const rawName = match[2];
    if (!rawName) continue;
    let fileName = rawName;
    try {
      fileName = decodeURIComponent(rawName);
    } catch {
      fileName = rawName;
    }
    if (!fileName || seen.has(fileName)) continue;
    seen.add(fileName);
    assets.push({
      name: fileName,
      browser_download_url: `https://github.com/yetone/magpie-releases/releases/download/${rawTag}/${rawName}`,
    });
  }
  return assets;
}

const MAGPIE_USER_AGENT = "DartBin-Pi";

function systemCurlBinary(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin" && existsSync("/usr/bin/curl")) return "/usr/bin/curl";
  if (platform === "win32") return "curl.exe";
  return "curl";
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex").toLowerCase()));
  });
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Response> {
  if (externalSignal?.aborted) throw createCancelledError();
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (externalSignal?.aborted) throw createCancelledError();
    if (timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
    throw err;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

export async function fetchAndStreamToFile(
  fetchFn: typeof fetch,
  url: string,
  destPath: string,
  options: {
    headers?: Record<string, string>;
    connectTimeoutMs?: number;
    stallTimeoutMs?: number;
    maxTotalMs?: number;
    signal?: AbortSignal;
    onProgress?: (progress: MagpieDownloadProgress) => void;
  } = {},
): Promise<{ size: number; total: number }> {
  const connectTimeoutMs = options.connectTimeoutMs ?? MAGPIE_DOWNLOAD_CONNECT_TIMEOUT_MS;
  const stallTimeoutMs = options.stallTimeoutMs ?? MAGPIE_DOWNLOAD_STALL_TIMEOUT_MS;
  const maxTotalMs = options.maxTotalMs ?? MAGPIE_DOWNLOAD_MAX_TOTAL_MS;

  if (options.signal?.aborted) throw createCancelledError();

  const controller = new AbortController();
  let abortReason: "cancel" | "connect" | "stall" | "total" | null = null;
  let resolveAbortSignal: (() => void) | null = null;
  const abortPromise = new Promise<"aborted">((resolveAbort) => {
    resolveAbortSignal = () => resolveAbort("aborted");
  });
  const abortWith = (reason: "cancel" | "connect" | "stall" | "total") => {
    if (abortReason) return;
    abortReason = reason;
    controller.abort();
    resolveAbortSignal?.();
  };

  const onExternalAbort = () => abortWith("cancel");
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const connectTimer = setTimeout(() => abortWith("connect"), connectTimeoutMs);
  const totalTimer = setTimeout(() => abortWith("total"), maxTotalMs);
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const clearAllTimers = () => {
    clearTimeout(connectTimer);
    clearTimeout(totalTimer);
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
    options.signal?.removeEventListener("abort", onExternalAbort);
  };
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => abortWith("stall"), stallTimeoutMs);
  };

  let fileStream: ReturnType<typeof createWriteStream> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  try {
    const res = await fetchFn(url, {
      headers: options.headers,
      signal: controller.signal,
    });
    clearTimeout(connectTimer);

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const clHeader = res.headers.get("content-length");
    const total = clHeader ? (Number.parseInt(clHeader, 10) || 0) : 0;
    const startedAt = Date.now();
    let downloaded = 0;
    let lastEmitAt = 0;
    const emitProgress = (force = false) => {
      if (!options.onProgress) return;
      const now = Date.now();
      if (!force && now - lastEmitAt < 250) return;
      lastEmitAt = now;
      const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
      options.onProgress({
        downloadedBytes: downloaded,
        totalBytes: total,
        bytesPerSec: Math.round(downloaded / elapsedSec),
      });
    };

    if (!res.body) {
      resetStallTimer();
      const bytes = Buffer.from(await res.arrayBuffer());
      writeFileSync(destPath, bytes);
      downloaded = bytes.length;
      emitProgress(true);
      return { size: downloaded, total: total || downloaded };
    }

    fileStream = createWriteStream(destPath);
    reader = (res.body as ReadableStream<Uint8Array>).getReader();
    emitProgress(true);
    resetStallTimer();

    while (true) {
      if (abortReason) break;
      const outcome = await Promise.race([
        reader.read().then((chunk) => ({ kind: "chunk" as const, chunk })),
        abortPromise.then(() => ({ kind: "aborted" as const })),
      ]);
      if (outcome.kind === "aborted" || abortReason) break;
      const { done, value } = outcome.chunk;
      if (done) break;
      if (value && value.byteLength > 0) {
        resetStallTimer();
        downloaded += value.byteLength;
        if (!fileStream.write(value)) {
          await new Promise<void>((resolveDrain, rejectDrain) => {
            const onDrain = () => {
              fileStream?.removeListener("error", onErr);
              resolveDrain();
            };
            const onErr = (e: Error) => {
              fileStream?.removeListener("drain", onDrain);
              rejectDrain(e);
            };
            fileStream?.once("drain", onDrain);
            fileStream?.once("error", onErr);
          });
        }
        emitProgress(false);
      }
    }

    if (abortReason === "cancel") throw createCancelledError();
    if (abortReason === "stall") {
      throw new Error(`下载停滞超时（连续 ${Math.round(stallTimeoutMs / 1000)}s 无新数据）`);
    }
    if (abortReason === "total") {
      throw new Error(`下载总耗时超过上限（${Math.round(maxTotalMs / 1000)}s）`);
    }

    await new Promise<void>((resolveClose, rejectClose) => {
      fileStream?.once("error", rejectClose);
      fileStream?.end(() => resolveClose());
    });
    fileStream = null;
    emitProgress(true);
    return { size: downloaded, total: total || downloaded };
  } catch (err) {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader = null;
    }
    if (fileStream) {
      fileStream.destroy();
      fileStream = null;
    }
    if (abortReason === "cancel" || options.signal?.aborted) {
      throw createCancelledError();
    }
    if (abortReason === "connect") {
      throw new Error(`连接超时（${Math.round(connectTimeoutMs / 1000)}s 未收到响应）`);
    }
    if (abortReason === "stall") {
      throw new Error(`下载停滞超时（连续 ${Math.round(stallTimeoutMs / 1000)}s 无新数据）`);
    }
    if (abortReason === "total") {
      throw new Error(`下载总耗时超过上限（${Math.round(maxTotalMs / 1000)}s）`);
    }
    throw err;
  } finally {
    clearAllTimers();
    if (fileStream) fileStream.destroy();
  }
}

export function parseMacScutilProxyOutput(output: string): string | null {
  const fields = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const m = rawLine.match(/^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/);
    if (m?.[1] && m[2]) {
      fields.set(m[1], m[2]);
    }
  }
  const pick = (enableKey: string, hostKey: string, portKey: string, scheme: string): string | null => {
    if (fields.get(enableKey) !== "1") return null;
    const host = fields.get(hostKey)?.trim();
    const portRaw = fields.get(portKey)?.trim();
    const port = portRaw ? Number.parseInt(portRaw, 10) : Number.NaN;
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
    const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `${scheme}://${formattedHost}:${port}`;
  };
  return (
    pick("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http") ??
    pick("HTTPEnable", "HTTPProxy", "HTTPPort", "http") ??
    pick("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5h")
  );
}

async function resolveMacSystemProxy(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (platform !== "darwin") return null;
  if (
    env.HTTPS_PROXY || env.https_proxy ||
    env.HTTP_PROXY || env.http_proxy ||
    env.ALL_PROXY || env.all_proxy
  ) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("/usr/sbin/scutil", ["--proxy"], {
      timeout: 2000,
      encoding: "utf8",
    });
    return parseMacScutilProxyOutput(stdout);
  } catch {
    return null;
  }
}

async function curlProxyArgs(platform: NodeJS.Platform): Promise<string[]> {
  const proxyUrl = await resolveMacSystemProxy(platform);
  return proxyUrl ? ["--proxy", proxyUrl] : [];
}

async function resolveLatestTagViaCurl(platform: NodeJS.Platform): Promise<string> {
  const curl = systemCurlBinary(platform);
  const proxyArgs = await curlProxyArgs(platform);
  const { stdout } = await execFileAsync(
    curl,
    [
      "--silent",
      "--show-error",
      "--location",
      "--head",
      ...proxyArgs,
      "--output",
      platform === "win32" ? "NUL" : "/dev/null",
      "--write-out",
      "%{url_effective}",
      "--connect-timeout",
      "12",
      "--max-time",
      "25",
      "--user-agent",
      MAGPIE_USER_AGENT,
      MAGPIE_RELEASES_WEB_URL,
    ],
    { timeout: 30_000, encoding: "utf8", windowsHide: true },
  );
  const tagName = extractTagFromReleaseLocation(stdout.trim());
  if (!tagName) {
    throw new Error("curl 未能解析到 Magpie 最新版本标签");
  }
  return tagName;
}

async function fetchTextViaCurl(url: string, platform: NodeJS.Platform): Promise<string> {
  const curl = systemCurlBinary(platform);
  const proxyArgs = await curlProxyArgs(platform);
  const { stdout } = await execFileAsync(
    curl,
    [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      ...proxyArgs,
      "--connect-timeout",
      "12",
      "--max-time",
      "25",
      "--user-agent",
      MAGPIE_USER_AGENT,
      url,
    ],
    { timeout: 30_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", windowsHide: true },
  );
  return stdout;
}

async function downloadFileViaCurl(
  url: string,
  destPath: string,
  platform: NodeJS.Platform,
  options: {
    signal?: AbortSignal;
    onProgress?: (progress: MagpieDownloadProgress) => void;
    expectedTotal?: number;
  } = {},
): Promise<void> {
  if (options.signal?.aborted) throw createCancelledError();
  const curl = systemCurlBinary(platform);
  const proxyArgs = await curlProxyArgs(platform);
  const args = [
    "--fail",
    "--silent",
    "--show-error",
    "--location",
    ...proxyArgs,
    "--connect-timeout",
    "15",
    "--speed-limit",
    "8192",
    "--speed-time",
    "25",
    "--max-time",
    "240",
    "--retry",
    "1",
    "--retry-delay",
    "2",
    "--user-agent",
    MAGPIE_USER_AGENT,
    "--output",
    destPath,
    url,
  ];

  await new Promise<void>((resolveCurl, rejectCurl) => {
    const startedAt = Date.now();
    const child = spawn(curl, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < 4096) stderr += chunk.toString();
    });

    const pollTimer = setInterval(() => {
      if (!options.onProgress) return;
      try {
        if (existsSync(destPath)) {
          const downloadedBytes = statSync(destPath).size;
          const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
          options.onProgress({
            downloadedBytes,
            totalBytes: options.expectedTotal ?? 0,
            bytesPerSec: Math.round(downloadedBytes / elapsedSec),
          });
        }
      } catch {
        // Ignore transient stat errors while curl writes.
      }
    }, 500);

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // Ignore kill failures on exited process.
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      clearInterval(pollTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.once("error", (err) => {
      cleanup();
      rejectCurl(options.signal?.aborted ? createCancelledError() : err);
    });
    child.once("close", (code) => {
      cleanup();
      if (options.signal?.aborted) {
        rejectCurl(createCancelledError());
        return;
      }
      if (code === 0) {
        resolveCurl();
      } else {
        const detail = stderr.trim();
        rejectCurl(new Error(detail || `curl exit ${code}`));
      }
    });
  });
}

async function clearMacQuarantineAttribute(filePath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "darwin") return;
  try {
    await execFileAsync("/usr/bin/xattr", ["-d", "com.apple.quarantine", filePath], {
      timeout: 3000,
      encoding: "utf8",
    });
  } catch {
    // Attribute is absent when downloaded without quarantine metadata.
  }
}

async function fetchMagpieReleaseViaGitHubWeb(
  fetchFn: typeof fetch,
  options: { allowCurlFallback: boolean; platform: NodeJS.Platform },
): Promise<Record<string, unknown>> {
  let tagName: string | null = null;
  let webErr: unknown = null;

  try {
    const latestRes = await fetchWithTimeout(
      fetchFn,
      MAGPIE_RELEASES_WEB_URL,
      {
        headers: {
          Accept: "text/html",
          "User-Agent": MAGPIE_USER_AGENT,
        },
        redirect: "manual",
        cache: "no-store",
      },
      12_000,
    );

    tagName =
      extractTagFromReleaseLocation(latestRes.headers.get("location")) ??
      extractTagFromReleaseLocation(latestRes.url || null);

    if (!tagName && latestRes.ok) {
      const body = await latestRes.text();
      const bodyMatch = body.match(/\/yetone\/magpie-releases\/releases\/tag\/([^"/?#<]+)/i);
      if (bodyMatch?.[1]) {
        try {
          tagName = decodeURIComponent(bodyMatch[1]).trim() || null;
        } catch {
          tagName = bodyMatch[1].trim() || null;
        }
      }
    }

    if (!tagName) {
      throw new Error(`GitHub Releases web HTTP ${latestRes.status}`);
    }
  } catch (err) {
    webErr = err;
    if (!options.allowCurlFallback) throw err;
    tagName = await resolveLatestTagViaCurl(options.platform);
  }

  if (!tagName) {
    throw webErr ?? new Error("无法解析 Magpie 最新版本标签");
  }

  const encodedTag = encodeURIComponent(tagName);
  const releaseUrl = `https://github.com/yetone/magpie-releases/releases/tag/${encodedTag}`;
  const shaUrl = `https://github.com/yetone/magpie-releases/releases/download/${encodedTag}/SHA256SUMS`;
  const expandedUrl = `https://github.com/yetone/magpie-releases/releases/expanded_assets/${encodedTag}`;

  let shaText: string | null = null;
  try {
    const shaRes = await fetchWithTimeout(
      fetchFn,
      shaUrl,
      {
        headers: {
          Accept: "text/plain",
          "User-Agent": MAGPIE_USER_AGENT,
        },
        cache: "no-store",
      },
      12_000,
    );
    if (shaRes.ok) {
      shaText = await shaRes.text();
    }
  } catch {
    if (options.allowCurlFallback) {
      try {
        shaText = await fetchTextViaCurl(shaUrl, options.platform);
      } catch {
        shaText = null;
      }
    }
  }

  if (shaText) {
    const assets = parseSha256SumsManifest(shaText, tagName);
    if (assets.length > 0) {
      return {
        tag_name: tagName,
        html_url: releaseUrl,
        published_at: null,
        assets,
      };
    }
  }

  let html: string;
  try {
    const expandedRes = await fetchWithTimeout(
      fetchFn,
      expandedUrl,
      {
        headers: {
          Accept: "text/html",
          "User-Agent": MAGPIE_USER_AGENT,
        },
        cache: "no-store",
      },
      12_000,
    );
    if (!expandedRes.ok) {
      throw new Error(`GitHub Releases expanded assets HTTP ${expandedRes.status}`);
    }
    html = await expandedRes.text();
  } catch (err) {
    if (!options.allowCurlFallback) throw err;
    html = await fetchTextViaCurl(expandedUrl, options.platform);
  }

  const assets = parseExpandedAssetsHtml(html, tagName);
  if (assets.length === 0) {
    throw new Error(`GitHub Releases assets missing for ${tagName}`);
  }
  return {
    tag_name: tagName,
    html_url: releaseUrl,
    published_at: null,
    assets,
    body: html,
  };
}

async function fetchOfficialMirrorManifest(
  fetchFn: typeof fetch,
  assetName: string | null,
  options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ version: string | null; asset: MagpieMirrorAsset | null } | null> {
  const env = options.env ?? process.env;
  const manifestUrl = env.DARTBIN_MAGPIE_MIRROR_URL?.trim() || DEFAULT_MAGPIE_MIRROR_MANIFEST_URL;
  if (!/^https?:\/\//i.test(manifestUrl) || /^(?:none|off)$/i.test(manifestUrl)) {
    return null;
  }
  try {
    const res = await fetchWithTimeout(
      fetchFn,
      manifestUrl,
      { headers: { Accept: "application/json", "User-Agent": MAGPIE_USER_AGENT }, cache: "no-store" },
      6_000,
      options.signal,
    );
    if (!res.ok) return null;
    const json: unknown = await res.json();
    const parsed = parseOfficialMirrorManifest(json, assetName);
    if (!parsed.asset) return null;
    return parsed;
  } catch (err) {
    if (isCancelError(err)) throw err;
    return null;
  }
}

export async function checkMagpieLatestRelease(options: {
  installedVersion: string | null;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
} = { installedVersion: null }): Promise<MagpieReleaseCheck> {
  const fetchFn = options.fetchImpl ?? fetch;
  const allowCurlFallback = options.fetchImpl === undefined;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  try {
    const githubToken =
      typeof process !== "undefined"
        ? (process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || "")
        : "";
    const apiHeaders: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": MAGPIE_USER_AGENT,
    };
    if (githubToken) {
      apiHeaders.Authorization = `Bearer ${githubToken}`;
    }

    let data: Record<string, unknown> | null = null;
    let apiError: Error | null = null;

    try {
      const res = await fetchWithTimeout(
        fetchFn,
        MAGPIE_RELEASES_API_URL,
        {
          headers: apiHeaders,
          cache: "no-store",
        },
        8_000,
        options.signal,
      );
      if (res.ok) {
        data = (await res.json()) as Record<string, unknown>;
      } else {
        apiError = new Error(`GitHub Releases HTTP ${res.status}`);
        logMagpie(`release API returned HTTP ${res.status}, falling back to github.com web`);
      }
    } catch (err) {
      if (isCancelError(err)) throw err;
      apiError = err instanceof Error ? err : new Error(errorMessage(err));
      logMagpie(`release API failed (${apiError.message}), falling back to github.com web`);
    }

    if (!data) {
      try {
        data = await fetchMagpieReleaseViaGitHubWeb(fetchFn, {
          allowCurlFallback,
          platform,
        });
      } catch (fallbackErr) {
        if (isCancelError(fallbackErr)) throw fallbackErr;
        logMagpie(`github.com web fallback failed (${errorMessage(fallbackErr)}), checking official mirror manifest`);
        const expectedAsset = getExpectedAssetName(platform, arch);
        const mirror = await fetchOfficialMirrorManifest(fetchFn, expectedAsset, { signal: options.signal });
        if (mirror?.asset && expectedAsset) {
          const updateAvailable = Boolean(
            options.installedVersion &&
              mirror.version &&
              compareMagpieVersions(mirror.version, options.installedVersion) > 0,
          );
          logMagpie(`using official mirror manifest v${mirror.version ?? "unknown"} (${expectedAsset})`);
          return {
            installedVersion: options.installedVersion,
            latestVersion: mirror.version,
            updateAvailable,
            releaseUrl: MAGPIE_RELEASES_WEB_URL,
            assetName: expectedAsset,
            assetUrl: mirror.asset.url,
            assetSha256: mirror.asset.sha256,
            publishedAt: null,
          };
        }
        if (apiError) {
          throw new Error(`${apiError.message}; fallback failed: ${errorMessage(fallbackErr)}`);
        }
        throw fallbackErr;
      }
    }

    const rawTag =
      (typeof data.tag_name === "string" && data.tag_name.trim()) ||
      (typeof data.name === "string" && data.name.trim()) ||
      "";
    const latestVersion = parseMagpieVersionOutput(rawTag) ?? (rawTag.replace(/^v/i, "") || null);
    const releaseUrl =
      (typeof data.html_url === "string" && data.html_url) ||
      "https://github.com/yetone/magpie-releases/releases/latest";
    const publishedAt = typeof data.published_at === "string" ? data.published_at : null;
    const { assetName, assetUrl, assetSha256 } = pickMagpieReleaseAsset(data, platform, arch);

    const updateAvailable = Boolean(
      options.installedVersion &&
        latestVersion &&
        compareMagpieVersions(latestVersion, options.installedVersion) > 0,
    );

    return {
      installedVersion: options.installedVersion,
      latestVersion,
      updateAvailable,
      releaseUrl,
      assetName,
      assetUrl,
      assetSha256,
      publishedAt,
    };
  } catch (err) {
    if (isCancelError(err)) throw err;
    return {
      installedVersion: options.installedVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: "https://github.com/yetone/magpie-releases/releases/latest",
      assetName: null,
      assetUrl: null,
      assetSha256: null,
      publishedAt: null,
      error: errorMessage(err),
    };
  }
}

function defaultManagedBinaryInstallPath(
  platform: NodeJS.Platform = process.platform,
  home: string = userHome(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || join(home, "AppData", "Local");
    return join(localAppData, "Programs", "magpie", "magpie.exe");
  }
  return join(home, ".local", "bin", "magpie");
}

export function hasExpectedBinaryMagic(
  header: Uint8Array,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (header.length < 4) return false;
  if (platform === "win32") {
    return header[0] === 0x4d && header[1] === 0x5a; // MZ
  }
  if (platform === "darwin") {
    const m =
      (
        (header[0] << 24) |
        (header[1] << 16) |
        (header[2] << 8) |
        header[3]
      ) >>> 0;
    return (
      m === 0xfeedfacf ||
      m === 0xcffaedfe ||
      m === 0xfeedface ||
      m === 0xcefaedfe ||
      m === 0xcafebabe ||
      m === 0xbebafeca
    );
  }
  if (platform === "linux") {
    return header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46; // \x7fELF
  }
  return true;
}

export function validateLocalMagpieBinary(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): { size: number } {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error("请先选择本地 Magpie 可执行文件。");
  }
  if (!existsSync(trimmed)) {
    throw new Error(`找不到指定的本地文件：${trimmed}`);
  }
  const st = statSync(trimmed);
  if (!st.isFile()) {
    throw new Error("所选路径不是有效文件。");
  }
  if (st.size < MAGPIE_MIN_BINARY_BYTES) {
    throw new Error(`文件体积过小（${st.size} B），可能下载不完整或不是 Magpie 可执行文件。`);
  }
  if (st.size > MAGPIE_MAX_BINARY_BYTES) {
    throw new Error("文件体积超出合理范围（> 500 MB），已中止导入。");
  }
  const header = Buffer.alloc(4);
  const fd = openSync(trimmed, "r");
  try {
    readSync(fd, header, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  if (!hasExpectedBinaryMagic(header, platform)) {
    const expect = platform === "win32" ? "Windows PE (.exe)" : platform === "darwin" ? "macOS Mach-O" : "Linux ELF";
    throw new Error(`文件格式与当前系统不匹配（预期 ${expect}，请确认是否选错平台或下载了错误页面）。`);
  }
  return { size: st.size };
}

export async function downloadOfficialMagpieBinary(options: {
  targetPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  stallTimeoutMs?: number;
  connectTimeoutMs?: number;
  maxTotalMs?: number;
  mirrorPrefixes?: readonly string[];
  onStage?: (stage: MagpieTaskStage, message: string, sourceLabel?: string | null) => void;
  onProgress?: (progress: MagpieDownloadProgress) => void;
} = {}): Promise<{ binaryPath: string; version: string | null; sourceLabel: string }> {
  const fetchFn = options.fetchImpl ?? fetch;
  const allowCurlFallback = options.fetchImpl === undefined;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;

  options.onStage?.("checking", "正在查询 Magpie 最新官方版本…", null);
  logMagpie(`checking latest release (${platform}/${arch})`);

  const release = await checkMagpieLatestRelease({
    installedVersion: null,
    platform,
    arch,
    // Keep `undefined` when no custom fetchImpl was supplied so curl fallback stays enabled.
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
  if (release.error) {
    logMagpie(`release check failed: ${release.error}`);
    throw new Error(`无法获取官方发布版本信息：${release.error}。可点击「打开官方下载页」手动下载后使用「导入本地安装包」。`);
  }
  if (!release.assetUrl) {
    throw new Error("未在 yetone/magpie-releases 中找到匹配当前系统架构的官方安装包。");
  }

  const targetPath = options.targetPath ?? defaultManagedBinaryInstallPath(platform);
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`无权创建或写入安装目录（${dirname(targetPath)}）：${errorMessage(err)}`);
    }
    throw err;
  }

  const tmpPath = `${targetPath}.download-${process.pid}-${Date.now()}`;
  const removeTmp = () => {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
  };

  interface DownloadCandidate {
    label: string;
    url: string;
    via: "fetch" | "curl";
    expectedSha256: string | null;
    expectedSize: number | null;
  }

  const candidates: DownloadCandidate[] = [
    {
      label: "GitHub 直连",
      url: release.assetUrl,
      via: "fetch",
      expectedSha256: release.assetSha256,
      expectedSize: null,
    },
  ];
  if (allowCurlFallback) {
    candidates.push({
      label: "GitHub 直连（curl）",
      url: release.assetUrl,
      via: "curl",
      expectedSha256: release.assetSha256,
      expectedSize: null,
    });
  }

  // Only consult official DartBin mirror manifest during fallback if real fetch is active
  // (or when caller did not supply a mock fetchImpl).
  if (allowCurlFallback) {
    const officialMirror = await fetchOfficialMirrorManifest(
      fetchFn,
      release.assetName ?? getExpectedAssetName(platform, arch),
      { signal: options.signal },
    );
    if (officialMirror?.asset && officialMirror.asset.url !== release.assetUrl) {
      candidates.push({
        label: "DartBin 官方镜像",
        url: officialMirror.asset.url,
        via: "fetch",
        expectedSha256: release.assetSha256 ?? officialMirror.asset.sha256,
        expectedSize: officialMirror.asset.size,
      });
    }
  }

  const mirrorPrefixes = options.mirrorPrefixes ?? resolveMagpieGithubMirrors();
  for (const mirror of buildMirrorCandidateUrls(release.assetUrl, release.assetSha256, mirrorPrefixes)) {
    candidates.push({
      label: mirror.label,
      url: mirror.url,
      via: "fetch",
      expectedSha256: release.assetSha256,
      expectedSize: null,
    });
  }

  let succeededLabel: string | null = null;
  const attemptErrors: string[] = [];

  try {
    for (const candidate of candidates) {
      if (options.signal?.aborted) throw createCancelledError();
      removeTmp();
      options.onStage?.("downloading", `正在通过 ${candidate.label} 下载 Magpie…`, candidate.label);
      options.onProgress?.({ downloadedBytes: 0, totalBytes: candidate.expectedSize ?? 0, bytesPerSec: 0 });
      logMagpie(`downloading v${release.latestVersion ?? "unknown"} via ${candidate.label} (${candidate.url})`);

      try {
        if (candidate.via === "curl") {
          await downloadFileViaCurl(candidate.url, tmpPath, platform, {
            signal: options.signal,
            onProgress: options.onProgress,
            expectedTotal: candidate.expectedSize ?? 0,
          });
        } else {
          await fetchAndStreamToFile(fetchFn, candidate.url, tmpPath, {
            headers: { "User-Agent": MAGPIE_USER_AGENT },
            connectTimeoutMs: options.connectTimeoutMs,
            stallTimeoutMs: options.stallTimeoutMs,
            maxTotalMs: options.maxTotalMs,
            signal: options.signal,
            onProgress: options.onProgress,
          });
        }

        const fileSize = statSync(tmpPath).size;
        if (fileSize < MAGPIE_MIN_BINARY_BYTES) {
          throw new Error(`下载体积异常（${fileSize} B）`);
        }
        if (candidate.expectedSha256) {
          options.onStage?.("verifying", `正在校验 SHA-256（${candidate.label}）…`, candidate.label);
          const digest = await computeFileSha256(tmpPath);
          if (digest !== candidate.expectedSha256.toLowerCase()) {
            const expectedShort = sliceText(candidate.expectedSha256, 0, 12);
            const actualShort = sliceText(digest, 0, 12);
            throw new Error(`SHA-256 校验未通过（期望 ${expectedShort}…，实际 ${actualShort}…）`);
          }
        }
        succeededLabel = candidate.label;
        logMagpie(`download verified via ${candidate.label} (${fileSize} B)`);
        break;
      } catch (err) {
        removeTmp();
        if (isCancelError(err)) throw err;
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code === "EACCES" || code === "EPERM") {
          throw new Error(`无权写入安装目录（${dirname(targetPath)}）：${errorMessage(err)}`);
        }
        const msg = errorMessage(err);
        attemptErrors.push(`${candidate.label}: ${msg}`);
        logMagpie(`candidate ${candidate.label} failed: ${msg}`);
      }
    }

    if (!succeededLabel) {
      throw new Error(
        `所有下载通道均失败（${attemptErrors.join("；")}）。若无代理或直连较慢，可点击「打开官方下载页」用浏览器下载后点击「导入本地安装包」。`,
      );
    }

    options.onStage?.("installing", "正在安装 Magpie 可执行文件…", succeededLabel);
    if (platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }
    await replaceBinaryAtomically(tmpPath, targetPath, { platform });
    await clearMacQuarantineAttribute(targetPath, platform);
  } catch (err) {
    removeTmp();
    if (isCancelError(err)) throw err;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`无权写入目标路径（${targetPath}）：${errorMessage(err)}`);
    }
    throw err;
  }

  const version = (await readMagpieBinaryVersion(targetPath)) ?? release.latestVersion;
  return { binaryPath: targetPath, version, sourceLabel: succeededLabel };
}

export async function importLocalMagpieBinary(options: {
  sourcePath: string;
  expectedSha256?: string;
  targetPath?: string;
  agentDir?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
} = { sourcePath: "" }): Promise<{ message: string; status: MagpiePluginStatus; sha256: string }> {
  const platform = options.platform ?? process.platform;
  const agentDir = options.agentDir ?? getAgentDir();
  const sourcePath = options.sourcePath.trim();

  logMagpie(`importing local binary from ${sourcePath}`);
  const { size } = validateLocalMagpieBinary(sourcePath, platform);
  const sha256 = await computeFileSha256(sourcePath);

  if (options.expectedSha256 && options.expectedSha256.trim()) {
    const expected = options.expectedSha256.trim().toLowerCase();
    if (!isValidSha256Hex(expected)) {
      throw new Error("提供的 SHA-256 格式不正确（应为 64 位十六进制字符串）。");
    }
    if (sha256 !== expected) {
      throw new Error(`本地文件 SHA-256 校验未通过（期望 ${sliceText(expected, 0, 12)}…，实际 ${sliceText(sha256, 0, 12)}…）。`);
    }
  }

  const cleaned = await cleanMagpieConflicts({ cwd: options.cwd, agentDir });
  const targetPath = options.targetPath ?? defaultManagedBinaryInstallPath(platform);
  try {
    mkdirSync(dirname(targetPath), { recursive: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`无权创建或写入安装目录（${dirname(targetPath)}）：${errorMessage(err)}`);
    }
    throw err;
  }

  const tmpPath = `${targetPath}.import-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(sourcePath, tmpPath);
    if (platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }
    await replaceBinaryAtomically(tmpPath, targetPath, { platform });
    await clearMacQuarantineAttribute(targetPath, platform);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "EACCES" || code === "EPERM") {
      throw new Error(`无权写入目标路径（${targetPath}）：${errorMessage(err)}`);
    }
    throw err;
  }

  logMagpie(`local binary installed to ${targetPath} (${size} B, sha256=${sha256.slice(0, 12)})`);
  await setMagpiePluginEnabled(true, { agentDir, cwd: options.cwd, fetchImpl: options.fetchImpl });
  const current = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  if (!current.gatewayOnline) {
    await startMagpieGateway({ agentDir, fetchImpl: options.fetchImpl });
  } else {
    await syncMagpieGatewayModelsToStore({ agentDir, fetchImpl: options.fetchImpl });
  }
  const finalStatus = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  const conflictSuffix = cleaned.cleanedCount > 0 ? `（已自动清理 ${cleaned.cleanedCount} 项冲突/失效插件配置）` : "";
  const message = `已导入本地 Magpie${finalStatus.installedVersion ? ` v${finalStatus.installedVersion}` : ""} 并接入 DartBin Pi${conflictSuffix}`;
  return { message, status: finalStatus, sha256 };
}

export async function syncMagpieGatewayModelsToStore(options: {
  agentDir?: string;
  fetchImpl?: typeof fetch;
  pruneRemovedModels?: boolean;
} = {}): Promise<{ syncedCount: number; online: boolean }> {
  const agentDir = options.agentDir ?? getAgentDir();
  const modelsPath = join(agentDir, "models.json");
  const modelsJson = readJsonObjectSafe(modelsPath) ?? {};
  const providers = isRecord(modelsJson.providers) ? { ...modelsJson.providers } : {};
  const existingMagpie = isRecord(providers.magpie) ? { ...providers.magpie } : null;

  const baseUrl =
    (typeof existingMagpie?.baseUrl === "string" && existingMagpie.baseUrl.trim()) ||
    DEFAULT_MAGPIE_GATEWAY_URL;
  const apiKey =
    (typeof existingMagpie?.apiKey === "string" && existingMagpie.apiKey.trim()) ||
    "magpie-pi";

  const probe = await probeMagpieGatewayModels(baseUrl, apiKey, options.fetchImpl, 4000);
  const existingCompat = isRecord(existingMagpie?.compat) ? existingMagpie!.compat : {};
  const baseEntry: Record<string, unknown> = {
    ...(existingMagpie ?? {}),
    name: typeof existingMagpie?.name === "string" && existingMagpie.name ? existingMagpie.name : "magpie",
    api: typeof existingMagpie?.api === "string" && existingMagpie.api ? existingMagpie.api : "openai-completions",
    baseUrl,
    apiKey,
    compat: {
      ...existingCompat,
      sendSessionAffinityHeaders: true,
    },
    models: Array.isArray(existingMagpie?.models) ? existingMagpie!.models : [],
  };

  let nextEntry = baseEntry;
  if (probe.online && probe.models.length > 0) {
    const merged = mergeDiscoveredModelsIntoProvider(baseEntry, probe.models);
    nextEntry = merged.nextProvider;
    if (options.pruneRemovedModels) {
      const liveIds = new Set(probe.models.map((m) => m.id));
      const keptModels = (Array.isArray(nextEntry.models) ? nextEntry.models : []).filter(
        (m) => isRecord(m) && typeof m.id === "string" && liveIds.has(m.id),
      );
      nextEntry = { ...nextEntry, models: keptModels };
      pruneStaleMagpieEnabledModels(agentDir, liveIds);
    }
  }

  providers.magpie = nextEntry;
  writeJsonAtomic(modelsPath, { ...modelsJson, providers });
  invalidateModelsCache();
  invalidateModelRuntimeWithExtensions();

  const finalCount = Array.isArray(nextEntry.models) ? nextEntry.models.length : 0;
  return { syncedCount: finalCount, online: probe.online };
}

function pruneStaleMagpieEnabledModels(agentDir: string, liveIds: Set<string>): void {
  const settingsPath = join(agentDir, "settings.json");
  const settings = readJsonObjectSafe(settingsPath);
  if (!settings || !Array.isArray(settings.enabledModels)) return;

  const filtered = settings.enabledModels.filter((entry) => {
    if (typeof entry !== "string") return true;
    if (!entry.startsWith("magpie/")) return true;
    const withoutProvider = entry.slice("magpie/".length);
    const modelId = withoutProvider.replace(/:(?:minimal|low|medium|high|xhigh|off|auto)$/i, "");
    return liveIds.has(modelId);
  });

  if (filtered.length !== settings.enabledModels.length) {
    writeJsonAtomic(settingsPath, { ...settings, enabledModels: filtered });
  }
}

export async function startMagpieGateway(options: {
  agentDir?: string;
  fetchImpl?: typeof fetch;
} = {}): Promise<{ online: boolean; message: string }> {
  const agentDir = options.agentDir ?? getAgentDir();
  const current = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  if (current.gatewayOnline) {
    return { online: true, message: "Magpie 本地网关已在运行中。" };
  }
  if (!current.binaryPath) {
    throw new Error("未检测到 Magpie 可执行文件，请先点击「一键安装」。");
  }

  if (process.platform === "darwin" && existsSync("/Applications/magpie.app")) {
    const opener = spawn("/usr/bin/open", ["-g", "-a", "/Applications/magpie.app"], {
      detached: true,
      stdio: "ignore",
    });
    opener.unref();
  } else {
    const child = spawn(current.binaryPath, ["serve"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  }

  const deadline = Date.now() + 3800;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 320));
    const probe = await probeMagpieGatewayModels(current.gatewayUrl, "magpie-pi", options.fetchImpl, 1200);
    if (probe.online) {
      await syncMagpieGatewayModelsToStore({ agentDir, fetchImpl: options.fetchImpl });
      return { online: true, message: "Magpie 本地网关已启动并同步模型目录。" };
    }
  }
  return {
    online: false,
    message: "已发出启动指令，网关仍在初始化中，可稍后点击刷新查看状态。",
  };
}

export async function setMagpiePluginEnabled(
  enabled: boolean,
  options: { agentDir?: string; cwd?: string; fetchImpl?: typeof fetch } = {},
): Promise<MagpiePluginStatus> {
  const agentDir = options.agentDir ?? getAgentDir();
  const modelsPath = join(agentDir, "models.json");
  const settingsPath = join(agentDir, "settings.json");
  const pausedPath = join(agentDir, PAUSED_STATE_FILENAME);
  const extActivePath = join(agentDir, "extensions", EXTENSION_FILENAME);
  const extDisabledPath = join(agentDir, "extensions", EXTENSION_DISABLED_FILENAME);

  if (!enabled) {
    const modelsJson = readJsonObjectSafe(modelsPath);
    const settingsJson = readJsonObjectSafe(settingsPath);
    const providers = isRecord(modelsJson?.providers) ? { ...modelsJson!.providers } : {};
    const currentMagpie = isRecord(providers.magpie) ? providers.magpie : undefined;

    const snapshot: PausedMagpieSnapshot = {
      savedAt: new Date().toISOString(),
      providerConfig: currentMagpie,
      previousDefaultProvider:
        typeof settingsJson?.defaultProvider === "string" ? settingsJson.defaultProvider : undefined,
      previousDefaultModel:
        typeof settingsJson?.defaultModel === "string" ? settingsJson.defaultModel : undefined,
    };
    if (currentMagpie || existsSync(extActivePath)) {
      writeJsonAtomic(pausedPath, snapshot as unknown as Record<string, unknown>);
    }

    if (modelsJson && isRecord(modelsJson.providers) && "magpie" in modelsJson.providers) {
      delete providers.magpie;
      writeJsonAtomic(modelsPath, { ...modelsJson, providers });
    }

    if (settingsJson && settingsJson.defaultProvider === "magpie") {
      const beforeSettings =
        readJsonObjectSafe(join(agentDir, "settings.json.before-magpie")) ??
        readJsonObjectSafe(join(agentDir, "settings.json.bak-pre-magpie"));
      const nextSettings: Record<string, unknown> = { ...settingsJson };
      if (typeof beforeSettings?.defaultProvider === "string" && beforeSettings.defaultProvider !== "magpie") {
        nextSettings.defaultProvider = beforeSettings.defaultProvider;
        if (typeof beforeSettings.defaultModel === "string") {
          nextSettings.defaultModel = beforeSettings.defaultModel;
        } else {
          delete nextSettings.defaultModel;
        }
      } else {
        delete nextSettings.defaultProvider;
        delete nextSettings.defaultModel;
      }
      writeJsonAtomic(settingsPath, nextSettings);
    }

    if (existsSync(extActivePath)) {
      try {
        renameSync(extActivePath, extDisabledPath);
      } catch {
        // Ignore if file was moved concurrently.
      }
    }

    invalidateModelsCache();
    invalidateModelRuntimeWithExtensions();
    return inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  }

  // Enable / Resume:
  await cleanMagpieConflicts({ cwd: options.cwd, agentDir });

  if (!existsSync(extActivePath) && existsSync(extDisabledPath)) {
    try {
      renameSync(extDisabledPath, extActivePath);
    } catch {
      // Ignore concurrent move.
    }
  }

  const pausedSnapshot = readJsonObjectSafe(pausedPath) as PausedMagpieSnapshot | null;
  const modelsJson = readJsonObjectSafe(modelsPath) ?? {};
  const providers = isRecord(modelsJson.providers) ? { ...modelsJson.providers } : {};

  if (!isRecord(providers.magpie)) {
    if (isRecord(pausedSnapshot?.providerConfig)) {
      const restored = { ...pausedSnapshot!.providerConfig };
      const compat = isRecord(restored.compat) ? restored.compat : {};
      restored.compat = { ...compat, sendSessionAffinityHeaders: true };
      providers.magpie = restored;
      writeJsonAtomic(modelsPath, { ...modelsJson, providers });
    }
  }

  await syncMagpieGatewayModelsToStore({ agentDir, fetchImpl: options.fetchImpl });

  if (pausedSnapshot?.previousDefaultProvider === "magpie") {
    const settingsJson = readJsonObjectSafe(settingsPath) ?? {};
    const nextSettings: Record<string, unknown> = {
      ...settingsJson,
      defaultProvider: "magpie",
    };
    if (pausedSnapshot.previousDefaultModel) {
      nextSettings.defaultModel = pausedSnapshot.previousDefaultModel;
    }
    writeJsonAtomic(settingsPath, nextSettings);
  }

  try {
    if (existsSync(pausedPath)) unlinkSync(pausedPath);
  } catch {
    // Best-effort cleanup.
  }

  invalidateModelsCache();
  invalidateModelRuntimeWithExtensions();
  return inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
}

export async function installOrAdoptMagpieEngine(options: {
  agentDir?: string;
  cwd?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onStage?: (stage: MagpieTaskStage, message: string, sourceLabel?: string | null) => void;
  onProgress?: (progress: MagpieDownloadProgress) => void;
} = {}): Promise<{ message: string; status: MagpiePluginStatus }> {
  const agentDir = options.agentDir ?? getAgentDir();
  const cleaned = await cleanMagpieConflicts({ cwd: options.cwd, agentDir });

  let bin = findMagpieBinary();
  let newlyDownloadedVersion: string | null = null;
  let sourceLabel: string | null = null;
  if (!bin) {
    const downloaded = await downloadOfficialMagpieBinary({
      fetchImpl: options.fetchImpl,
      signal: options.signal,
      onStage: options.onStage,
      onProgress: options.onProgress,
    });
    bin = downloaded.binaryPath;
    newlyDownloadedVersion = downloaded.version;
    sourceLabel = downloaded.sourceLabel;
  }

  options.onStage?.("starting-gateway", "正在接入 DartBin Pi 并启动本地网关…", sourceLabel);
  await setMagpiePluginEnabled(true, { agentDir, cwd: options.cwd, fetchImpl: options.fetchImpl });
  const current = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  if (!current.gatewayOnline && bin) {
    await startMagpieGateway({ agentDir, fetchImpl: options.fetchImpl });
  } else {
    await syncMagpieGatewayModelsToStore({ agentDir, fetchImpl: options.fetchImpl });
  }

  const finalStatus = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  const conflictSuffix = cleaned.cleanedCount > 0 ? `（已自动清理 ${cleaned.cleanedCount} 项冲突/失效插件配置）` : "";
  const sourceSuffix = sourceLabel ? `（来源：${sourceLabel}）` : "";
  const message = newlyDownloadedVersion
    ? `已安装官方 Magpie v${newlyDownloadedVersion} 并接入 DartBin Pi${sourceSuffix}${conflictSuffix}`
    : `已纳管本机官方 Magpie${finalStatus.installedVersion ? ` v${finalStatus.installedVersion}` : ""}${conflictSuffix}`;

  logMagpie(message);
  return { message, status: finalStatus };
}

function isWindowsLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

async function stopMagpieGracefullyOnWindows(binaryPath: string): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    await execFileAsync(binaryPath, ["stop"], {
      timeout: 4000,
      encoding: "utf8",
      windowsHide: true,
    });
  } catch {
    // Graceful stop may not be supported or gateway may not respond.
  }
}

async function forceKillMagpieOnWindows(binaryPath: string): Promise<void> {
  if (process.platform !== "win32") return;
  const exeName = basename(binaryPath);
  if (exeName.toLowerCase() === "magpie.exe") {
    try {
      await execFileAsync("taskkill", ["/F", "/IM", exeName], {
        timeout: 4000,
        encoding: "utf8",
        windowsHide: true,
      });
    } catch {
      // Ignore when no process is running.
    }
  }
}

export async function replaceBinaryAtomically(
  tmpPath: string,
  targetPath: string,
  options: {
    platform?: NodeJS.Platform;
    renameFn?: (from: string, to: string) => void;
    stopGraceful?: (binaryPath: string) => Promise<void>;
    forceKill?: (binaryPath: string) => Promise<void>;
    sleepFn?: (ms: number) => Promise<void>;
    retryDelaysMs?: number[];
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const renameFn = options.renameFn ?? renameSync;
  const stopGraceful = options.stopGraceful ?? stopMagpieGracefullyOnWindows;
  const forceKill = options.forceKill ?? forceKillMagpieOnWindows;
  const sleepFn = options.sleepFn ?? ((ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms)));
  const retryDelaysMs = options.retryDelaysMs ?? [250, 500, 1000];

  try {
    renameFn(tmpPath, targetPath);
    return;
  } catch (renameErr) {
    if (platform !== "win32" || !isWindowsLockError(renameErr)) {
      throw renameErr;
    }
  }

  // On Windows, a running magpie.exe gateway (or Defender AV scan) can lock the
  // executable against overwrite. Try graceful stop first; only escalate to
  // taskkill /F if the file remains locked, then retry with backoff.
  await stopGraceful(targetPath);
  await sleepFn(retryDelaysMs[0] ?? 250);
  try {
    renameFn(tmpPath, targetPath);
    return;
  } catch (afterGracefulErr) {
    if (!isWindowsLockError(afterGracefulErr)) {
      throw afterGracefulErr;
    }
  }

  await forceKill(targetPath);
  let lastErr: unknown;
  for (const delayMs of retryDelaysMs) {
    await sleepFn(delayMs);
    try {
      renameFn(tmpPath, targetPath);
      return;
    } catch (retryErr) {
      if (!isWindowsLockError(retryErr)) {
        throw retryErr;
      }
      lastErr = retryErr;
    }
  }
  throw lastErr;
}

export async function upgradeMagpieEngine(options: {
  agentDir?: string;
  cwd?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  onStage?: (stage: MagpieTaskStage, message: string, sourceLabel?: string | null) => void;
  onProgress?: (progress: MagpieDownloadProgress) => void;
} = {}): Promise<{ message: string; status: MagpiePluginStatus }> {
  const agentDir = options.agentDir ?? getAgentDir();
  await cleanMagpieConflicts({ cwd: options.cwd, agentDir });

  const before = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  if (!before.binaryPath) {
    return installOrAdoptMagpieEngine(options);
  }

  const wasGatewayOnline = before.gatewayOnline;

  if (before.installMethod === "homebrew") {
    options.onStage?.("installing", "正在通过 Homebrew 升级 Magpie…", "Homebrew");
    await execFileAsync("brew", ["upgrade", "magpie"], { timeout: 180_000, encoding: "utf8" });
  } else if (before.installMethod === "scoop") {
    options.onStage?.("installing", "正在通过 Scoop 升级 Magpie…", "Scoop");
    await execFileAsync("scoop", ["update", "magpie"], {
      timeout: 180_000,
      encoding: "utf8",
      windowsHide: true,
      shell: process.platform === "win32",
    });
  } else if (before.installMethod === "nix") {
    throw new Error("当前 Magpie 由 Nix 管理，请在终端执行 `nix profile upgrade --all` 进行升级。");
  } else {
    options.onStage?.("downloading", "正在尝试使用 Magpie 内置命令升级…", "内置升级");
    try {
      await execFileAsync(before.binaryPath, ["update"], {
        timeout: 120_000,
        encoding: "utf8",
        windowsHide: true,
      });
    } catch (cliErr) {
      // Fallback to verified SHA-256 direct binary replacement for script-managed binaries.
      if (before.installMethod === "script") {
        logMagpie(`built-in magpie update failed (${errorMessage(cliErr)}), falling back to verified download`);
        await downloadOfficialMagpieBinary({
          targetPath: before.binaryPath,
          fetchImpl: options.fetchImpl,
          signal: options.signal,
          onStage: options.onStage,
          onProgress: options.onProgress,
        });
      } else {
        throw cliErr;
      }
    }
  }

  options.onStage?.("starting-gateway", "正在刷新本地网关与模型目录…", null);
  let after = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  if (wasGatewayOnline && !after.gatewayOnline) {
    await startMagpieGateway({ agentDir, fetchImpl: options.fetchImpl });
    after = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  } else if (after.gatewayOnline) {
    await syncMagpieGatewayModelsToStore({ agentDir, fetchImpl: options.fetchImpl, pruneRemovedModels: true });
    after = await inspectMagpieStatus({ agentDir, fetchImpl: options.fetchImpl });
  }

  const fromVer = before.installedVersion ?? "旧版本";
  const toVer = after.installedVersion ?? fromVer;
  const message =
    toVer !== fromVer
      ? `Magpie 已从 v${fromVer} 升级至 v${toVer}，模型目录已同步刷新`
      : `Magpie 已是最新版本（v${toVer}）`;

  logMagpie(message);
  return { message, status: after };
}

interface MagpieTaskStore {
  snapshot: MagpieTaskSnapshot;
  controller: AbortController | null;
}

const MAGPIE_TASK_STORE_KEY = "__dartbinMagpieTaskStore";

function createIdleTaskSnapshot(): MagpieTaskSnapshot {
  return {
    id: null,
    action: null,
    stage: "idle",
    running: false,
    message: null,
    error: null,
    sourceLabel: null,
    downloadedBytes: 0,
    totalBytes: 0,
    bytesPerSec: 0,
    version: null,
    startedAt: null,
    updatedAt: Date.now(),
    finishedAt: null,
  };
}

function getMagpieTaskStore(): MagpieTaskStore {
  const g = globalThis as Record<string, unknown>;
  const existing = g[MAGPIE_TASK_STORE_KEY] as MagpieTaskStore | undefined;
  if (existing?.snapshot) return existing;
  const created: MagpieTaskStore = {
    snapshot: createIdleTaskSnapshot(),
    controller: null,
  };
  g[MAGPIE_TASK_STORE_KEY] = created;
  return created;
}

export function getMagpieTaskSnapshot(): MagpieTaskSnapshot {
  return { ...getMagpieTaskStore().snapshot };
}

export function cancelMagpieBackgroundTask(): MagpieTaskSnapshot {
  const store = getMagpieTaskStore();
  if (store.snapshot.running && store.controller) {
    logMagpie(`cancelling task ${store.snapshot.id ?? ""}`);
    store.controller.abort();
    store.controller = null;
    store.snapshot = {
      ...store.snapshot,
      stage: "cancelled",
      running: false,
      message: "已取消安装任务",
      bytesPerSec: 0,
      updatedAt: Date.now(),
      finishedAt: Date.now(),
    };
  }
  return { ...store.snapshot };
}

export function startMagpieBackgroundTask(
  action: "install" | "upgrade",
  options: {
    cwd?: string;
    agentDir?: string;
    fetchImpl?: typeof fetch;
  } = {},
): MagpieTaskSnapshot {
  const store = getMagpieTaskStore();
  if (store.snapshot.running) {
    return { ...store.snapshot };
  }

  const now = Date.now();
  const id = `magpie-${now}-${Math.random().toString(36).slice(2, 8)}`;
  const controller = new AbortController();
  store.controller = controller;
  store.snapshot = {
    id,
    action,
    stage: "checking",
    running: true,
    message: action === "install" ? "正在准备安装 Magpie…" : "正在准备升级 Magpie…",
    error: null,
    sourceLabel: null,
    downloadedBytes: 0,
    totalBytes: 0,
    bytesPerSec: 0,
    version: null,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
  };

  const patch = (next: Partial<MagpieTaskSnapshot>) => {
    if (store.snapshot.id !== id) return;
    store.snapshot = { ...store.snapshot, ...next, updatedAt: Date.now() };
  };

  const run = action === "install" ? installOrAdoptMagpieEngine : upgradeMagpieEngine;
  void run({
    cwd: options.cwd,
    agentDir: options.agentDir,
    fetchImpl: options.fetchImpl,
    signal: controller.signal,
    onStage: (stage, message, sourceLabel) => {
      patch({
        stage,
        message,
        ...(sourceLabel !== undefined ? { sourceLabel } : {}),
        ...(stage === "checking" || stage === "verifying" || stage === "installing" || stage === "starting-gateway"
          ? { bytesPerSec: 0 }
          : {}),
      });
    },
    onProgress: (progress) => {
      patch({
        downloadedBytes: progress.downloadedBytes,
        totalBytes: progress.totalBytes,
        bytesPerSec: progress.bytesPerSec,
      });
    },
  })
    .then((result) => {
      if (store.snapshot.id !== id) return;
      store.controller = null;
      patch({
        stage: "completed",
        running: false,
        message: result.message,
        error: null,
        version: result.status.installedVersion,
        bytesPerSec: 0,
        finishedAt: Date.now(),
      });
    })
    .catch((err) => {
      if (store.snapshot.id !== id) return;
      store.controller = null;
      if (isCancelError(err) || controller.signal.aborted) {
        patch({
          stage: "cancelled",
          running: false,
          message: "已取消安装任务",
          error: null,
          bytesPerSec: 0,
          finishedAt: Date.now(),
        });
        return;
      }
      const msg = errorMessage(err);
      logMagpie(`task ${id} failed: ${msg}`);
      patch({
        stage: "failed",
        running: false,
        message: null,
        error: msg,
        bytesPerSec: 0,
        finishedAt: Date.now(),
      });
    });

  return { ...store.snapshot };
}
