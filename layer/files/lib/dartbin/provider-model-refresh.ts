import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { shareModelCatalogRefresh, type CatalogRefreshResult } from "@/lib/model-catalog-refresh";
import { getModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { invalidateModelsCache } from "@/lib/models-cache";
import { ModelsConfigReadError, readModelsConfig, writeModelsConfig } from "@/lib/models-config-store";
import { resolveModelDiscoveryAuth, type ModelDiscoveryAuth } from "@/lib/model-discovery-auth";
import { buildModelsListUrl, parseDiscoveredModels, type DiscoveredModel } from "@/lib/model-discovery";
import { isPiOffline } from "@/lib/pi-offline";
import { isRecord } from "@/lib/is-record";
import { shouldRefreshRollingUpstreamName } from "@/lib/dartbin/model-display-name";

export { shouldRefreshRollingUpstreamName };

const DEFAULT_CUSTOM_DISCOVERY_TIMEOUT_MS = 12_000;
const DEFAULT_LIVE_BUILTIN_TIMEOUT_MS = 8_000;
const PI_DEV_CATALOG_BASE_URL = "https://pi.dev";
/**
 * Forward-compatible User-Agent used ONLY for `?types=chat` catalog fetches, paired
 * with strict `providerSupportedApis` filtering so newer Pi releases (e.g. 1.10+)
 * that bump `pi.dev`'s minimum-version gate for image/classifier changes never freeze
 * chat model updates (such as DeepSeek 1017 -> 1214) on pinned SDK builds.
 */
const FORWARD_COMPAT_CHAT_UA = "pi/1.99.0";
const BUILTIN_DATA_FLOOR_MS = Date.parse("2026-11-27T16:40:10.684Z");

export type ResolveDiscoveryAuthFn = (
  providerName: string,
  provider: Record<string, unknown>,
) => Promise<ModelDiscoveryAuth>;

export interface CustomProvidersSyncResult {
  completed: boolean;
  changed: boolean;
  addedCount: number;
  providersChecked: number;
  providersSucceeded: number;
}

export interface BuiltinLiveSyncResult {
  completed: boolean;
  changed: boolean;
  addedCount: number;
  updatedCount: number;
  providersChecked: number;
  providersSucceeded: number;
}

export interface UnifiedModelsRefreshResult extends CatalogRefreshResult {
  customAdded: number;
  customProvidersChecked: number;
  customProvidersSucceeded: number;
  builtinLiveUpdated?: number;
  revision: number;
}

export interface ModelsRefreshStatus {
  running: boolean;
  revision: number;
  changed: boolean;
  completedOnce: boolean;
}

interface GlobalRefreshState {
  running: boolean;
  revision: number;
  lastChanged: boolean;
  completedOnce: boolean;
  activePass: Map<string, Promise<UnifiedModelsRefreshResult>>;
}

declare global {
  var __dartbinModelRefreshState: GlobalRefreshState | undefined;
}

function getRefreshState(): GlobalRefreshState {
  if (!globalThis.__dartbinModelRefreshState) {
    globalThis.__dartbinModelRefreshState = {
      running: false,
      revision: 0,
      lastChanged: false,
      completedOnce: false,
      activePass: new Map(),
    };
  }
  return globalThis.__dartbinModelRefreshState;
}

export function getProviderModelsRefreshStatus(): ModelsRefreshStatus {
  const st = getRefreshState();
  return {
    running: st.running || st.activePass.size > 0,
    revision: st.revision,
    changed: st.lastChanged,
    completedOnce: st.completedOnce,
  };
}

export function buildDiscoveryRequestHeaders(
  api: string,
  apiKey: string | undefined,
  configured: Record<string, string>,
): Headers {
  const headers = new Headers(configured);
  if (!headers.has("accept")) headers.set("Accept", "application/json");
  if (!apiKey) return headers;

  if (api === "anthropic-messages") {
    if (!headers.has("x-api-key")) headers.set("x-api-key", apiKey);
    if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01");
  } else if (api === "google-generative-ai") {
    if (!headers.has("x-goog-api-key")) headers.set("x-goog-api-key", apiKey);
  } else if (!headers.has("authorization")) {
    headers.set("Authorization", `Bearer ${apiKey}`);
  }
  return headers;
}

/**
 * Non-destructively merges upstream `/models` discovery results into a `models.json`
 * provider entry:
 * - Preserves custom user nicknames and overrides (`cost`, `samplingParams`,
 *   `samplingParamsByThinkingLevel`, `inputLimits`, `compat`, custom `contextWindow`, etc.).
 * - Automatically updates rolling upstream versioned display names (e.g. `1017` -> `1214`).
 * - Backfills newly advertised capabilities onto existing models when previously omitted.
 * - Appends all newly discovered models from the upstream endpoint.
 */
export function mergeDiscoveredModelsIntoProvider(
  providerEntry: Record<string, unknown>,
  discovered: readonly DiscoveredModel[],
): { nextProvider: Record<string, unknown>; changed: boolean; addedCount: number } {
  if (!discovered.length) {
    return { nextProvider: providerEntry, changed: false, addedCount: 0 };
  }

  const rawExisting = Array.isArray(providerEntry.models) ? providerEntry.models : [];
  const byDiscoveredId = new Map<string, DiscoveredModel>();
  for (const item of discovered) {
    if (item.id && !byDiscoveredId.has(item.id)) byDiscoveredId.set(item.id, item);
  }

  let changed = false;
  let addedCount = 0;
  const seenIds = new Set<string>();
  const nextModels: unknown[] = [];

  for (const existing of rawExisting) {
    if (!isRecord(existing) || typeof existing.id !== "string" || !existing.id.trim()) {
      nextModels.push(existing);
      continue;
    }
    const id = existing.id.trim();
    seenIds.add(id);
    const upstream = byDiscoveredId.get(id);
    if (!upstream) {
      nextModels.push(existing);
      continue;
    }

    let entryChanged = false;
    const updated: Record<string, unknown> = { ...existing };

    if (shouldRefreshRollingUpstreamName(updated.name, upstream.name, id)) {
      updated.name = upstream.name!.trim();
      entryChanged = true;
    }

    for (const capKey of ["reasoning", "thinkingLevelMap", "input", "contextWindow", "maxTokens"] as const) {
      if (updated[capKey] === undefined && upstream[capKey] !== undefined) {
        updated[capKey] = upstream[capKey];
        entryChanged = true;
      }
    }
    if (entryChanged) changed = true;
    nextModels.push(entryChanged ? updated : existing);
  }

  for (const item of byDiscoveredId.values()) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    nextModels.push({ ...item });
    addedCount += 1;
    changed = true;
  }

  if (!changed) {
    return { nextProvider: providerEntry, changed: false, addedCount: 0 };
  }
  return {
    nextProvider: { ...providerEntry, models: nextModels },
    changed: true,
    addedCount,
  };
}

async function fetchProviderDiscoveredModels(
  providerId: string,
  providerEntry: Record<string, unknown>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
  resolveAuth: ResolveDiscoveryAuthFn,
): Promise<DiscoveredModel[] | null> {
  const configuredBaseUrl = typeof providerEntry.baseUrl === "string" ? providerEntry.baseUrl.trim() : "";
  const configuredApi = typeof providerEntry.api === "string" && providerEntry.api ? providerEntry.api : "";

  let auth: ModelDiscoveryAuth;
  try {
    auth = await resolveAuth(providerId, providerEntry);
  } catch {
    if (!configuredBaseUrl) return null;
    auth = { headers: {} };
  }

  if (typeof providerEntry.apiKey === "string" && providerEntry.apiKey.trim() && !auth.apiKey) {
    return null;
  }

  // Fall back to pi's built-in provider baseUrl when models.json omits baseUrl.
  const baseUrl = configuredBaseUrl || auth.baseUrl || "";
  if (!baseUrl) return null;
  const api = configuredApi || auth.api || "openai-completions";
  const endpoint = buildModelsListUrl(baseUrl, api);

  const response = await fetchImpl(endpoint, {
    cache: "no-store",
    headers: buildDiscoveryRequestHeaders(api, auth.apiKey, auth.headers),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return null;
  const text = await response.text();
  const payload = JSON.parse(text) as unknown;
  const models = parseDiscoveredModels(payload);
  return models.length > 0 ? models : null;
}

/**
 * Queries `/models` endpoints for custom providers configured in `~/.pi/agent/models.json`
 * (entries with a `baseUrl` or an explicit `models` list) and non-destructively syncs
 * newly published models and updated rolling display names.
 */
export async function syncCustomProvidersModels(options: {
  provider?: string;
  timeoutMs?: number;
  modelsPath?: string;
  fetchImpl?: typeof fetch;
  resolveAuth?: ResolveDiscoveryAuthFn;
} = {}): Promise<CustomProvidersSyncResult> {
  if (isPiOffline()) {
    return { completed: false, changed: false, addedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  let config: Record<string, unknown>;
  try {
    config = readModelsConfig(options.modelsPath);
  } catch (error) {
    if (error instanceof ModelsConfigReadError) {
      return { completed: false, changed: false, addedCount: 0, providersChecked: 0, providersSucceeded: 0 };
    }
    return { completed: false, changed: false, addedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  if (!isRecord(config.providers)) {
    return { completed: true, changed: false, addedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  const entries = Object.entries(config.providers).filter(([id, entry]) => {
    if (options.provider && id !== options.provider) return false;
    if (!isRecord(entry)) return false;
    const hasBaseUrl = typeof entry.baseUrl === "string" && entry.baseUrl.trim().length > 0;
    const hasModelsList = Array.isArray(entry.models) && entry.models.length > 0;
    return hasBaseUrl || hasModelsList;
  }) as [string, Record<string, unknown>][];

  if (entries.length === 0) {
    return { completed: true, changed: false, addedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_CUSTOM_DISCOVERY_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveAuth = options.resolveAuth ?? resolveModelDiscoveryAuth;

  const outcomes = await Promise.allSettled(
    entries.map(async ([providerId, entry]) => ({
      providerId,
      discovered: await fetchProviderDiscoveredModels(providerId, entry, timeoutMs, fetchImpl, resolveAuth),
    })),
  );

  // Re-read latest models.json right before writing so a concurrent user edit is not clobbered.
  let latestConfig: Record<string, unknown>;
  try {
    latestConfig = readModelsConfig(options.modelsPath);
  } catch {
    return { completed: false, changed: false, addedCount: 0, providersChecked: entries.length, providersSucceeded: 0 };
  }
  if (!isRecord(latestConfig.providers)) {
    return { completed: false, changed: false, addedCount: 0, providersChecked: entries.length, providersSucceeded: 0 };
  }

  const nextProviders: Record<string, unknown> = { ...latestConfig.providers };
  let totalAdded = 0;
  let anyChanged = false;
  let succeeded = 0;

  for (const outcome of outcomes) {
    if (outcome.status !== "fulfilled" || !outcome.value.discovered) continue;
    succeeded += 1;
    const currentEntry = nextProviders[outcome.value.providerId];
    if (!isRecord(currentEntry)) continue;
    const merged = mergeDiscoveredModelsIntoProvider(currentEntry, outcome.value.discovered);
    if (merged.changed) {
      nextProviders[outcome.value.providerId] = merged.nextProvider;
      totalAdded += merged.addedCount;
      anyChanged = true;
    }
  }

  if (anyChanged) {
    try {
      writeModelsConfig({ ...latestConfig, providers: nextProviders }, options.modelsPath);
      invalidateModelsCache();
    } catch {
      return {
        completed: false,
        changed: false,
        addedCount: 0,
        providersChecked: entries.length,
        providersSucceeded: succeeded,
      };
    }
  }

  return {
    completed: succeeded === entries.length,
    changed: anyChanged,
    addedCount: totalAdded,
    providersChecked: entries.length,
    providersSucceeded: succeeded,
  };
}

// ── Built-in Providers Live `/models` + Forward-Compatible `pi.dev` Fusion ───

const NON_CHAT_MODEL_TYPES = new Set([
  "embedding", "embeddings", "rerank", "reranker", "tts", "asr", "audio",
  "speech", "image", "images", "video", "moderation", "classifier",
]);

const NON_CHAT_ID_PATTERN =
  /(?:^|[\-_/:.])(?:embed|embedding|embeddings|rerank|reranker|whisper|tts|asr|speech|transcribe|moderation|babbage|davinci|dall-e|imagen|veo|sora|flux|stable-diffusion|sdxl|ocr|realtime|audio-preview)(?:$|[\-_/:.\d])|^text-embedding/i;

const LEGACY_CLUTTER_ID_PATTERN =
  /^(?:gpt-3\.5|gpt-4-(?:0|1106|32k|turbo|vision)|claude-[12](?:$|[.\-])|claude-3-(?:haiku|sonnet|opus)-2024|claude-instant|gemini-1\.|gemini-pro(?:$|-vision)|chat-bison|text-bison)/i;

function extractRawObjectsById(payload: unknown): Map<string, Record<string, unknown>> {
  const list: unknown[] = Array.isArray(payload)
    ? payload
    : isRecord(payload)
    ? (["data", "models", "results", "items"]
        .map((k) => payload[k])
        .find((c) => Array.isArray(c) || isRecord(c)) as unknown[] | Record<string, unknown> | undefined) instanceof Array
      ? (["data", "models", "results", "items"].map((k) => payload[k]).find(Array.isArray) as unknown[])
      : (() => {
          const obj = ["data", "models", "results", "items"].map((k) => payload[k]).find(isRecord);
          return obj ? Object.values(obj) : [];
        })()
    : [];

  const map = new Map<string, Record<string, unknown>>();
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawId =
      (typeof item.id === "string" && item.id.trim()) ||
      (typeof item.model === "string" && item.model.trim()) ||
      (typeof item.name === "string" && item.name.trim()) ||
      "";
    if (!rawId) continue;
    const id = rawId.startsWith("models/") ? rawId.slice("models/".length) : rawId;
    if (id && !map.has(id)) map.set(id, item);
  }
  return map;
}

export function isLikelyNewChatModelCandidate(raw: Record<string, unknown> | undefined, id: string): boolean {
  if (!id || NON_CHAT_ID_PATTERN.test(id) || LEGACY_CLUTTER_ID_PATTERN.test(id)) {
    return false;
  }
  if (!raw) return true;

  if (typeof raw.type === "string" && NON_CHAT_MODEL_TYPES.has(raw.type.trim().toLowerCase())) {
    return false;
  }

  const genMethods = Array.isArray(raw.supportedGenerationMethods)
    ? raw.supportedGenerationMethods
    : Array.isArray(raw.supported_generation_methods)
    ? raw.supported_generation_methods
    : undefined;
  if (genMethods && !genMethods.includes("generateContent")) {
    return false;
  }

  const modalities = isRecord(raw.modalities) ? raw.modalities : undefined;
  const arch = isRecord(raw.architecture) ? raw.architecture : undefined;
  const outputMods = [raw.output_modalities, arch?.output_modalities, modalities?.output].find(Array.isArray);
  if (outputMods && outputMods.length > 0) {
    const lower = outputMods.filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase());
    if (lower.length > 0 && !lower.includes("text")) return false;
  }

  return true;
}

function rawAdvertisesEffort(raw: Record<string, unknown> | undefined): boolean {
  if (!raw) return false;
  if (Array.isArray(raw.supported_efforts) && raw.supported_efforts.length > 0) return true;
  if (Array.isArray(raw.supportedEfforts) && raw.supportedEfforts.length > 0) return true;
  if (isRecord(raw.effort)) {
    const levels = raw.effort.supported_levels ?? raw.effort.supportedLevels;
    if (Array.isArray(levels) && levels.length > 0) return true;
  }
  return false;
}

function stringHeaders(headers: Record<string, unknown> | undefined): Record<string, string> {
  if (!isRecord(headers)) return {};
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) i += 1;
  return i;
}

function pickClosestSiblingTemplate(
  candidates: readonly Record<string, unknown>[],
  newId: string,
): Record<string, unknown> {
  const lowerNew = newId.toLowerCase();
  let best = candidates[0];
  let bestScore = -1;
  for (const candidate of candidates) {
    const cid = typeof candidate.id === "string" ? candidate.id.toLowerCase() : "";
    const score = commonPrefixLength(cid, lowerNew);
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return best;
}

function providerModelsSignature(models: readonly Record<string, unknown>[]): string {
  return models
    .map((m) => {
      const input = Array.isArray(m.input) ? m.input.join(",") : "";
      return `${String(m.id)}\0${String(m.name ?? "")}\0${String(m.contextWindow ?? "")}\0${String(m.maxTokens ?? "")}\0${input}`;
    })
    .sort()
    .join("\n");
}

interface StoredCatalogFileEntry {
  models: Record<string, unknown>[];
  lastModified?: number;
  checkedAt?: number;
  etag?: string;
}

function readModelsStoreFile(storePath: string): Record<string, StoredCatalogFileEntry> {
  if (!existsSync(storePath)) return {};
  try {
    const content = readFileSync(storePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = content.trim() ? (JSON.parse(content) as unknown) : {};
    return isRecord(parsed) ? (parsed as Record<string, StoredCatalogFileEntry>) : {};
  } catch {
    return {};
  }
}

function writeModelsStoreFileAtomic(storePath: string, data: Record<string, StoredCatalogFileEntry>): void {
  const dir = dirname(storePath);
  mkdirSync(dir, { recursive: true });
  let existingMode: number | undefined;
  try {
    if (existsSync(storePath)) existingMode = statSync(storePath).mode;
  } catch {
    // Default permissions apply when file does not exist yet.
  }
  const tmpPath = join(dir, `.models-store.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    if (existingMode !== undefined) {
      try {
        chmodSync(tmpPath, existingMode);
      } catch {
        // Ignore chmod restrictions on Windows/FAT volumes.
      }
    }
    renameSync(tmpPath, storePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

async function fetchForwardCompatPiDevChatCatalog(
  providerId: string,
  supportedApis: ReadonlySet<string>,
  catalogBaseUrl: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>[] | null> {
  try {
    const url = new URL(`/api/models/providers/${encodeURIComponent(providerId)}`, catalogBaseUrl);
    url.searchParams.set("types", "chat");
    const res = await fetchImpl(url, {
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "User-Agent": FORWARD_COMPAT_CHAT_UA,
      },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 6_000)),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as unknown;
    const entries: unknown[] | undefined = Array.isArray(raw)
      ? raw
      : isRecord(raw) && Array.isArray(raw.models)
      ? raw.models
      : isRecord(raw)
      ? Object.values(raw)
      : undefined;
    if (!entries) return null;
    const valid = entries
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === "string" && Boolean(item.id.trim()))
      .filter((item) => (item.type === undefined || item.type === "chat") && typeof item.api === "string" && supportedApis.has(item.api))
      .map((item) => ({ ...item, provider: providerId, type: "chat" }));
    return valid.length > 0 ? valid : null;
  } catch {
    return null;
  }
}

export interface MinimalLiveRuntime {
  getProviders(): readonly { id: string; name: string; baseUrl?: string }[];
  getRegisteredProviderIds(): readonly string[];
  hasConfiguredAuth(providerId: string): boolean;
  getModels(providerId?: string): readonly Record<string, unknown>[];
  getAllModels?(providerId?: string): readonly Record<string, unknown>[];
  getAuth(
    model: unknown,
  ): Promise<{ auth: { apiKey?: string; headers?: Record<string, unknown>; baseUrl?: string } } | undefined>;
  refresh(options?: { allowNetwork?: boolean; providers?: readonly string[] }): Promise<unknown>;
}

/**
 * Queries both the forward-compatible `pi.dev` chat catalog AND the authenticated
 * built-in provider's own live `/models` API (e.g. `https://api.deepseek.com/models`,
 * `https://opencode.ai/inference/go/openai/v1/models`, `https://openrouter.ai/api/v1/models/user`)
 * and atomically updates `~/.pi/agent/models-store.json` so same-day model updates
 * (like DeepSeek `1017` -> `1214`) appear immediately without waiting on SDK upgrades.
 */
export async function syncBuiltinProvidersLiveModels(options: {
  provider?: string;
  timeoutMs?: number;
  modelsPath?: string;
  modelsStorePath?: string;
  catalogBaseUrl?: string;
  enablePiDevForwardCatalog?: boolean;
  fetchImpl?: typeof fetch;
  getRuntime?: () => Promise<MinimalLiveRuntime>;
} = {}): Promise<BuiltinLiveSyncResult> {
  if (isPiOffline()) {
    return { completed: false, changed: false, addedCount: 0, updatedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  let runtime: MinimalLiveRuntime;
  try {
    runtime = options.getRuntime
      ? await options.getRuntime()
      : ((await getModelRuntimeWithExtensions()) as unknown as MinimalLiveRuntime);
  } catch {
    return { completed: false, changed: false, addedCount: 0, updatedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  const customModelsListProviders = new Set<string>();
  try {
    const cfg = readModelsConfig(options.modelsPath);
    if (isRecord(cfg.providers)) {
      for (const [id, entry] of Object.entries(cfg.providers)) {
        if (isRecord(entry) && Array.isArray(entry.models) && entry.models.length > 0) {
          customModelsListProviders.add(id);
        }
      }
    }
  } catch {
    // Proceed even if models.json does not exist yet.
  }

  const extensionIds = new Set(runtime.getRegisteredProviderIds());
  const candidates = runtime.getProviders().filter((p) => {
    if (options.provider && p.id !== options.provider) return false;
    if (p.id === "llama.cpp" || p.id === "radius") return false;
    if (extensionIds.has(p.id) || customModelsListProviders.has(p.id)) return false;
    return runtime.hasConfiguredAuth(p.id);
  });

  if (candidates.length === 0) {
    return { completed: true, changed: false, addedCount: 0, updatedCount: 0, providersChecked: 0, providersSucceeded: 0 };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_LIVE_BUILTIN_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const catalogBaseUrl = options.catalogBaseUrl ?? PI_DEV_CATALOG_BASE_URL;
  const enablePiDevForward = options.enablePiDevForwardCatalog !== false;
  const storePath = options.modelsStorePath ?? join(getAgentDir(), "models-store.json");
  const priorStore = readModelsStoreFile(storePath);

  const storeUpdates = new Map<string, Record<string, unknown>[]>();
  let totalAdded = 0;
  let totalUpdated = 0;
  let providersSucceeded = 0;

  await Promise.all(
    candidates.map(async (provider) => {
      const providerId = provider.id;
      const currentChat = runtime.getModels(providerId).map((m) => ({ ...m }));
      if (currentChat.length === 0) return;

      const beforeSig = providerModelsSignature(currentChat);
      const supportedApis = new Set(
        currentChat.map((m) => (typeof m.api === "string" ? m.api : "")).filter(Boolean),
      );
      if (supportedApis.size === 0) return;

      // Preserve non-chat models (e.g. OpenRouter image/classifier entries) untouched in store.
      const allModels = runtime.getAllModels ? runtime.getAllModels(providerId) : currentChat;
      const nonChatModels = allModels.filter((m) => typeof m.type === "string" && m.type !== "chat");

      const workingMap = new Map<string, Record<string, unknown>>();
      for (const m of currentChat) {
        if (typeof m.id === "string") workingMap.set(m.id, { ...m });
      }

      let anySourceSucceeded = false;

      // 1. Forward-compatible pi.dev chat catalog shard (unlocks post-1.9.0 curated updates)
      if (enablePiDevForward) {
        const piDevModels = await fetchForwardCompatPiDevChatCatalog(
          providerId,
          supportedApis,
          catalogBaseUrl,
          timeoutMs,
          fetchImpl,
        );
        if (piDevModels && piDevModels.length > 0) {
          anySourceSucceeded = true;
          for (const item of piDevModels) {
            const id = String(item.id);
            workingMap.set(id, { ...item, provider: providerId, type: "chat" });
          }
        }
      }

      // 2. Direct live provider `/models` endpoint(s) (instant Day-0 names & models)
      const endpointGroups = new Map<string, { url: URL; api: string; baseUrl: string; models: Record<string, unknown>[] }>();
      if (providerId === "openrouter") {
        const base = (provider.baseUrl || "https://openrouter.ai/api/v1").replace(/\/+$/, "");
        const url = new URL(`${base}/models/user`);
        endpointGroups.set(url.toString(), {
          url,
          api: "openai-completions",
          baseUrl: base,
          models: Array.from(workingMap.values()),
        });
      } else {
        for (const m of workingMap.values()) {
          const baseUrl =
            (typeof m.baseUrl === "string" && m.baseUrl.trim()) ||
            (typeof provider.baseUrl === "string" && provider.baseUrl.trim()) ||
            "";
          const api = typeof m.api === "string" && m.api ? m.api : "openai-completions";
          if (!baseUrl) continue;
          let listUrl: URL;
          try {
            listUrl = buildModelsListUrl(baseUrl, api);
          } catch {
            continue;
          }
          const key = listUrl.toString();
          const group = endpointGroups.get(key);
          if (group) {
            group.models.push(m);
          } else {
            endpointGroups.set(key, { url: listUrl, api, baseUrl, models: [m] });
          }
        }
      }

      const priorDynamicIds = new Set(
        (priorStore[providerId]?.models ?? [])
          .map((m) => (isRecord(m) && typeof m.id === "string" ? m.id : ""))
          .filter(Boolean),
      );

      for (const group of endpointGroups.values()) {
        const sample = group.models[0];
        if (!sample) continue;
        let authRes: Awaited<ReturnType<MinimalLiveRuntime["getAuth"]>>;
        try {
          authRes = await runtime.getAuth(sample);
        } catch {
          continue;
        }
        if (!authRes) continue;

        let response: Response;
        try {
          response = await fetchImpl(group.url, {
            cache: "no-store",
            headers: buildDiscoveryRequestHeaders(
              group.api,
              authRes.auth.apiKey,
              stringHeaders(authRes.auth.headers),
            ),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch {
          continue;
        }
        if (!response.ok) continue;

        let payload: unknown;
        try {
          payload = JSON.parse(await response.text());
        } catch {
          continue;
        }

        const discovered = parseDiscoveredModels(payload);
        if (discovered.length === 0) continue;
        anySourceSucceeded = true;

        const rawById = extractRawObjectsById(payload);
        const discoveredById = new Map(discovered.map((d) => [d.id, d]));

        // 2a. Update existing chat models on this endpoint (e.g. rolling `deepseek-flash` name 1017 -> 1214)
        for (const existing of group.models) {
          const id = String(existing.id);
          const live = discoveredById.get(id);
          if (!live) {
            // If this ID was only from a stale dynamic overlay and the live endpoint retired it, prune it.
            if (priorDynamicIds.has(id) && providerId !== "opencode-go") {
              workingMap.delete(id);
            }
            continue;
          }

          const raw = rawById.get(id);
          const next = { ...existing };
          let itemUpdated = false;

          if (live.name && live.name !== id && live.name !== next.name) {
            next.name = live.name;
            itemUpdated = true;
          }
          if (live.contextWindow && live.contextWindow !== next.contextWindow) {
            next.contextWindow = live.contextWindow;
            itemUpdated = true;
          }
          if (live.maxTokens && live.maxTokens !== next.maxTokens) {
            next.maxTokens = live.maxTokens;
            itemUpdated = true;
          }
          if (live.input && JSON.stringify(live.input) !== JSON.stringify(next.input)) {
            next.input = live.input;
            itemUpdated = true;
          }
          if ((live.reasoning || rawAdvertisesEffort(raw)) && next.reasoning !== true) {
            next.reasoning = true;
            itemUpdated = true;
          }
          if (live.thinkingLevelMap && JSON.stringify(live.thinkingLevelMap) !== JSON.stringify(next.thinkingLevelMap)) {
            next.thinkingLevelMap = live.thinkingLevelMap;
            itemUpdated = true;
          }

          if (itemUpdated) {
            workingMap.set(id, next);
            totalUpdated += 1;
          }
        }

        // 2b. Add brand-new chat models discovered on this endpoint (excluding OpenRouter's 300+ catalog unless already curated)
        if (providerId !== "openrouter") {
          for (const live of discovered) {
            if (workingMap.has(live.id)) continue;
            const raw = rawById.get(live.id);
            if (!isLikelyNewChatModelCandidate(raw, live.id)) continue;

            const template = pickClosestSiblingTemplate(group.models, live.id);
            const hasReasoning = Boolean(live.reasoning || rawAdvertisesEffort(raw) || ( /deepseek|reasoner|r1|thinking|qwq/i.test(live.id) && template.reasoning === true));
            const synthesized: Record<string, unknown> = {
              id: live.id,
              name: live.name ?? live.id,
              api: typeof template.api === "string" ? template.api : group.api,
              provider: providerId,
              baseUrl: typeof template.baseUrl === "string" ? template.baseUrl : group.baseUrl,
              reasoning: hasReasoning,
              ...(live.thinkingLevelMap
                ? { thinkingLevelMap: live.thinkingLevelMap }
                : hasReasoning && isRecord(template.thinkingLevelMap)
                ? { thinkingLevelMap: template.thinkingLevelMap }
                : {}),
              input: live.input ?? (Array.isArray(template.input) ? template.input : ["text"]),
              ...(isRecord(template.inputLimits) ? { inputLimits: template.inputLimits } : {}),
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow:
                live.contextWindow ??
                (typeof template.contextWindow === "number" ? template.contextWindow : 128_000),
              maxTokens:
                live.maxTokens ??
                (typeof template.maxTokens === "number" ? template.maxTokens : 16_384),
              ...(isRecord(template.compat) ? { compat: template.compat } : {}),
              type: "chat",
            };
            workingMap.set(live.id, synthesized);
            totalAdded += 1;
          }
        }
      }

      if (anySourceSucceeded) {
        providersSucceeded += 1;
      }

      const nextChatModels = Array.from(workingMap.values());
      const afterSig = providerModelsSignature(nextChatModels);
      if (afterSig !== beforeSig) {
        storeUpdates.set(providerId, [...nextChatModels, ...nonChatModels.map((m) => ({ ...m }))]);
      }
    }),
  );

  if (storeUpdates.size > 0) {
    try {
      const latestStore = readModelsStoreFile(storePath);
      const now = Date.now();
      for (const [providerId, models] of storeUpdates) {
        const prevLastMod = latestStore[providerId]?.lastModified ?? BUILTIN_DATA_FLOOR_MS;
        latestStore[providerId] = {
          models,
          lastModified: Math.max(now, prevLastMod + 1),
          checkedAt: now,
        };
      }
      writeModelsStoreFileAtomic(storePath, latestStore);
      await runtime.refresh({
        allowNetwork: false,
        providers: [...storeUpdates.keys()],
      });
      invalidateModelsCache();
    } catch {
      return {
        completed: false,
        changed: false,
        addedCount: 0,
        updatedCount: 0,
        providersChecked: candidates.length,
        providersSucceeded,
      };
    }
  }

  return {
    completed: providersSucceeded > 0 || candidates.length === 0,
    changed: storeUpdates.size > 0,
    addedCount: totalAdded,
    updatedCount: totalUpdated,
    providersChecked: candidates.length,
    providersSucceeded,
  };
}

/**
 * Unified provider model refresh covering:
 * 1. Built-in / OAuth / API-key / extension provider catalogs (`shareModelCatalogRefresh`)
 * 2. Built-in authenticated providers live `/models` + forward-compatible `pi.dev` fusion (`syncBuiltinProvidersLiveModels`)
 * 3. Custom `models.json` endpoint providers (`syncCustomProvidersModels`)
 */
export function runProviderModelsRefresh(options: {
  provider?: string;
  isStartup?: boolean;
  catalogRefresh?: () => Promise<CatalogRefreshResult>;
} = {}): Promise<UnifiedModelsRefreshResult> {
  const key = options.provider ? `provider:${options.provider}` : "__all__";
  const st = getRefreshState();
  const existing = st.activePass.get(key);
  if (existing) return existing;

  st.running = true;
  const runCatalog = options.catalogRefresh ?? (() => (
    options.provider
      ? shareModelCatalogRefresh({ providers: [options.provider] })
      : shareModelCatalogRefresh()
  ));

  const pass = (async (): Promise<UnifiedModelsRefreshResult> => {
    // Run pi.dev catalog pass and custom models.json pass first, then overlay live
    // authenticated built-in `/models` endpoints onto `models-store.json` sequentially
    // so live provider truth always wins over a lagging static mirror.
    const [catalog, custom] = await Promise.all([
      runCatalog(),
      syncCustomProvidersModels({
        provider: options.provider,
        timeoutMs: options.isStartup ? 10_000 : DEFAULT_CUSTOM_DISCOVERY_TIMEOUT_MS,
      }),
    ]);

    const liveBuiltin = await syncBuiltinProvidersLiveModels({
      provider: options.provider,
      timeoutMs: options.isStartup ? 7_000 : DEFAULT_LIVE_BUILTIN_TIMEOUT_MS,
    });

    const changed = catalog.changed || custom.changed || liveBuiltin.changed;
    invalidateModelsCache();

    const firstStartupPass = Boolean(options.isStartup && !st.completedOnce);
    st.completedOnce = true;
    if (changed || firstStartupPass) {
      st.revision += 1;
    }
    if (changed) {
      st.lastChanged = true;
    }

    const anyLiveOrCustomSucceeded =
      liveBuiltin.providersSucceeded > 0 || custom.providersSucceeded > 0;
    const completed = options.provider
      ? Boolean(catalog.completed || anyLiveOrCustomSucceeded)
      : Boolean(
          (catalog.completed || liveBuiltin.providersSucceeded > 0) &&
            (custom.providersChecked === 0 || custom.providersSucceeded > 0),
        );

    return {
      completed,
      changed,
      ...(catalog.reason && !anyLiveOrCustomSucceeded ? { reason: catalog.reason } : {}),
      customAdded: custom.addedCount + liveBuiltin.addedCount,
      customProvidersChecked: custom.providersChecked,
      customProvidersSucceeded: custom.providersSucceeded,
      builtinLiveUpdated: liveBuiltin.updatedCount + liveBuiltin.addedCount,
      revision: st.revision,
    };
  })().finally(() => {
    st.activePass.delete(key);
    st.running = st.activePass.size > 0;
  });

  st.activePass.set(key, pass);
  return pass;
}
