import { shareModelCatalogRefresh } from "@/lib/model-catalog-refresh";
import { cleanMagpieConflicts } from "@/lib/dartbin/magpie-plugin";
import { runProviderModelsRefresh } from "@/lib/dartbin/provider-model-refresh";

let started = false;

/**
 * One bounded provider-model refresh pass when the server boots:
 * cleans any conflicting third-party Magpie packages or stale broken package paths first,
 * then refreshes both built-in/extension catalogs (`shareModelCatalogRefresh()`)
 * and custom `models.json` provider `/models` endpoints in parallel.
 */
export function refreshModelsOnceAtStartup(): void {
  if (started) return;
  started = true;
  void (async () => {
    try {
      const cleaned = await cleanMagpieConflicts();
      if (cleaned.cleanedCount > 0) {
        console.log(`[plugins] startup cleaned ${cleaned.cleanedCount} conflicting/broken package entry(ies)`);
      }
    } catch {
      // Non-fatal startup hygiene check.
    }
    return runProviderModelsRefresh({
      isStartup: true,
      catalogRefresh: () => shareModelCatalogRefresh(),
    });
  })().then(
    (result) => {
      const reason = result.reason ? ` reason=${result.reason}` : "";
      const customInfo = result.customProvidersChecked > 0
        ? ` custom=${result.customProvidersSucceeded}/${result.customProvidersChecked}(+${result.customAdded})`
        : "";
      console.log(
        `[models] startup catalog refresh: completed=${result.completed} changed=${result.changed}${customInfo}${reason}`,
      );
    },
    (error) => {
      console.error("[models] startup catalog refresh failed:", error instanceof Error ? error.message : error);
    },
  );
}
