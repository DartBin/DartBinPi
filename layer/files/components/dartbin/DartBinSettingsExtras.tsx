"use client";

import { useI18n } from "@/hooks/useI18n";
import { APP_VERSION_DISPLAY, PRODUCT_NAME } from "@/lib/branding";
import { AppUpdatesSection } from "../AppUpdatesSection";
import { ArtifactsSettingRow } from "../ArtifactsSettingRow";
import { ChatsSettingsSection } from "../ChatsSettingsSection";
import { DesktopAppSection } from "../desktop/DesktopAppSection";
import { RelaySection } from "../RelaySection";
import { RemoteAccessSection } from "../RemoteAccessSection";
import { TerminalSettingsSection } from "../TerminalSettingsSection";
import { ThemeEffectsSettings } from "./ThemeEffectsSettings";

export function DartBinAppearanceSettings() {
  return <ThemeEffectsSettings />;
}

export function DartBinArtifactsSettings() {
  return (
    <section className="settings-general-section">
      <ArtifactsSettingRow />
    </section>
  );
}

export function DartBinWorkspaceSettings() {
  return (
    <>
      <TerminalSettingsSection />
      <ChatsSettingsSection />
    </>
  );
}

export function DartBinRemoteSettings() {
  return (
    <>
      <RelaySection />
      <RemoteAccessSection />
    </>
  );
}

export function DartBinGeneralFooter({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const { t } = useI18n();
  return (
    <>
      <DesktopAppSection />
      <AppUpdatesSection onBusyChange={onBusyChange} />
      <footer className="settings-general-section settings-general-about">
        <p className="settings-general-tagline">
          {t("appSettings.tagline", { product: PRODUCT_NAME })} · v{APP_VERSION_DISPLAY}
        </p>
      </footer>
    </>
  );
}
