"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isTauriDesktop } from "@/lib/desktop-updater";
import { formatRuntimeBundleLabel } from "@/lib/dartbin/runtime-bundle";
import { ConfigButton } from "../SettingsUi";

interface RuntimeStatus {
  version: string;
  piWebVersion?: string | null;
  overlayHash?: string | null;
  bundleId?: string;
  pending: string | null;
  configured: boolean;
  recovered: boolean;
  canRestart?: boolean;
}

export function PiRuntimeSettings({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<RuntimeStatus | null>(null);
  const [available, setAvailable] = useState<string | null>(null);
  const [latest, setLatest] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<"check" | "install" | "restart" | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isTauriDesktop()) return;
    let mounted = true;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<RuntimeStatus>("pi_runtime_status"))
      .then((value) => { if (mounted) setStatus(value); })
      .catch(() => {});
    return () => { mounted = false; };
  }, []);

  async function check() {
    setBusy("check");
    setChecked(false);
    setAvailable(null);
    setError("");
    try {
      const upstream = fetch("/api/versions?check=1", { cache: "no-store" })
        .then(async (response) => {
          const result = response.ok ? await response.json() as { latest?: string } : null;
          setLatest(result?.latest ?? null);
        })
        .catch(() => setLatest(null));
      if (status?.configured) {
        const { invoke } = await import("@tauri-apps/api/core");
        setAvailable(await invoke<string | null>("pi_runtime_check"));
      }
      setChecked(true);
      await upstream;
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function install() {
    if (!available) return;
    setError("");
    setBusy("install");
    onBusyChange(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const pending = await invoke<string>("pi_runtime_install", { version: available });
      setStatus((current) => current && { ...current, pending });
      setAvailable(null);
    } catch (cause) {
      setError(String(cause));
    } finally {
      onBusyChange(false);
      setBusy(null);
    }
  }

  async function restart() {
    if (!window.confirm(t("piRuntime.restartConfirm"))) return;
    setError("");
    setBusy("restart");
    onBusyChange(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("pi_runtime_restart");
    } catch (cause) {
      setError(String(cause));
      setBusy(null);
      onBusyChange(false);
    }
  }

  if (!status) return null;
  return (
    <section className="settings-general-section settings-updates">
      <h3 className="settings-general-heading">{t("piRuntime.heading")}</h3>
      <div className="settings-update-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row">
            <dt>{t("piRuntime.current")}</dt>
            <dd>v{status.version}</dd>
          </div>
          {available && !status.pending && (
            <div className="settings-update-row">
              <dt>{t("piRuntime.available")}</dt><dd>v{formatRuntimeBundleLabel(available)}</dd>
            </div>
          )}
          {latest && (
            <div className="settings-update-row">
              <dt>{t("piRuntime.upstream")}</dt><dd>v{latest}</dd>
            </div>
          )}
        </dl>
        <div className="settings-update-side">
          <ConfigButton variant="secondary" disabled={Boolean(busy)} onClick={() => void check()}>
            {busy === "check" ? t("piRuntime.checking") : t("piRuntime.check")}
          </ConfigButton>
          {status.pending && status.canRestart && (
            <ConfigButton variant="primary" disabled={Boolean(busy)} onClick={() => void restart()}>
              {busy === "restart" ? t("piRuntime.restarting") : t("piRuntime.restart")}
            </ConfigButton>
          )}
          {available && !status.pending && (
            <ConfigButton variant="primary" disabled={Boolean(busy)} onClick={() => void install()}>
              {t("piRuntime.install", { version: formatRuntimeBundleLabel(available) })}
            </ConfigButton>
          )}
        </div>
      </div>
      <p className="settings-general-description" role="status">
        {busy === "install" ? t("piRuntime.installing")
          : status.pending ? t(status.canRestart ? "piRuntime.pending" : "piRuntime.pendingManual", { version: formatRuntimeBundleLabel(status.pending) })
          : status.recovered ? t("piRuntime.recovered")
          : !status.configured ? t("piRuntime.keyRequired")
          : checked && !available ? t("piRuntime.noRelease") : null}
      </p>
      {error && <p className="settings-general-error" role="alert">{error}</p>}
    </section>
  );
}
