import { shareModelCatalogRefresh } from "@/lib/model-catalog-refresh";

let started = false;

/**
 * One provider-catalog pass when the server boots.
 *
 * Without it a model a provider shipped since the last run — or one just added
 * to `models.json` — only appears after someone presses "Refresh catalog". The
 * pass is bounded (15s), never rejects, and leaves the stored catalogs in place
 * when it fails, so it runs unawaited and startup is not held up by a slow
 * provider.
 */
export function refreshModelsOnceAtStartup(): void {
  if (started) return;
  started = true;
  void shareModelCatalogRefresh().then(
    (result) => {
      const reason = result.reason ? ` reason=${result.reason}` : "";
      console.log(`[models] startup catalog refresh: completed=${result.completed} changed=${result.changed}${reason}`);
    },
    (error) => {
      console.error("[models] startup catalog refresh failed:", error instanceof Error ? error.message : error);
    },
  );
}
