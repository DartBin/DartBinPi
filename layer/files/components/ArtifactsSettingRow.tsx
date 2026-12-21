"use client";

import { useI18n } from "@/hooks/useI18n";
import { ServerSwitchSettingRow } from "./ServerSwitchSettingRow";

/**
 * Settings › General › Chat: whether sessions tell the model it can answer
 * with artifacts. Rendering `:::artifact` blocks does not depend on it.
 */
export function ArtifactsSettingRow() {
  const { t } = useI18n();
  return (
    <ServerSwitchSettingRow
      endpoint="/api/artifacts/settings"
      label={t("settings.artifacts")}
      hint={t("settings.artifactsHint")}
      failedHint={t("settings.artifactsFailed")}
      defaultEnabled
    />
  );
}
