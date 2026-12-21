/**
 * Browser-safe helpers for non-destructively refreshing rolling upstream model
 * display names (e.g. `"DeepSeek V4.1 Flash 1017"` -> `"DeepSeek V4.1 Flash 1214"`)
 * without overwriting intentional user nicknames.
 */

/**
 * Strips build/date snapshot tokens (e.g. `1017`, `1214`, `0731`, `20261214`, `preview`, `latest`)
 * and punctuation so rolling version bumps of the same upstream model family can be recognized
 * without overwriting custom user nicknames (like `"My Custom Qwen4"`).
 */
export function normalizeModelStem(label: string): string {
  return label
    .replace(
      /(?:^|[\s\-_./:(])(?:v?\d{4}-\d{2}-\d{2}|\d{8}|\d{6}|\d{4}|preview|exp|experimental|beta|latest)(?=$|[\s\-_./:)])/gi,
      " ",
    )
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * Determines whether an existing `models.json` display `name` should be refreshed to
 * `upstreamName` during discovery:
 * - Refreshes when `existingName` is empty, equals `modelId`, matches `modelId`'s stem,
 *   or shares the same model stem as `upstreamName` (e.g. `"DeepSeek V4.1 Flash 1017"`
 *   -> `"DeepSeek V4.1 Flash 1214"` or `"DeepSeek-V4.1-Flash"`).
 * - Preserves intentional user nicknames (e.g. `"My Custom Qwen4"`).
 */
export function shouldRefreshRollingUpstreamName(
  existingName: unknown,
  upstreamName: string | undefined,
  modelId: string,
): boolean {
  if (!upstreamName || !upstreamName.trim() || upstreamName.trim() === modelId) {
    return false;
  }
  const cleanUpstream = upstreamName.trim();
  if (typeof existingName !== "string" || !existingName.trim()) {
    return true;
  }
  const cleanExisting = existingName.trim();
  if (cleanExisting === cleanUpstream) {
    return false;
  }
  if (cleanExisting === modelId) {
    return true;
  }
  const existingStem = normalizeModelStem(cleanExisting);
  if (!existingStem) return true;
  const upstreamStem = normalizeModelStem(cleanUpstream);
  const idStem = normalizeModelStem(modelId);
  return existingStem === upstreamStem || existingStem === idStem;
}

/**
 * Returns a fresh shallow array of `existingModels` with rolling upstream display names
 * updated from `discovered` (first discovered entry wins per model `id`), preserving all
 * custom nicknames and model fields. Callers may safely append newly discovered models.
 */
export function mergeDiscoveredModelNames<T extends { id: string; name?: string }>(
  existingModels: readonly T[],
  discovered: readonly { id: string; name?: string }[],
): T[] {
  if (!discovered.length || !existingModels.length) {
    return [...existingModels];
  }
  const byDiscoveredId = new Map<string, { id: string; name?: string }>();
  for (const item of discovered) {
    if (item.id && !byDiscoveredId.has(item.id)) byDiscoveredId.set(item.id, item);
  }
  return existingModels.map((existing) => {
    const upstream = byDiscoveredId.get(existing.id);
    if (!upstream || !shouldRefreshRollingUpstreamName(existing.name, upstream.name, existing.id)) {
      return existing;
    }
    return { ...existing, name: upstream.name!.trim() };
  });
}
