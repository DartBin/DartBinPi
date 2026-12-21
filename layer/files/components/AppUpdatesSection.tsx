"use client";

import { useCallback, useEffect, useState } from "react";
import type { AppUpdateResponse } from "@/lib/api-types";
import { isNewerStableVersion } from "@/lib/app-update";
import {
  APP_RELEASES_URL,
  APP_VERSION,
  APP_VERSION_DISPLAY,
} from "@/lib/branding";
import { handleExternalLinkClick } from "@/lib/desktop-native";
import { isTauriDesktop } from "@/lib/desktop-updater";
import { formatBytes } from "@/lib/dartbin/app-updater";
import { useAppUpdater } from "@/lib/dartbin/use-app-updater";
import { useI18n } from "@/hooks/useI18n";
import { formatRuntimeBundleLabel } from "@/lib/dartbin/runtime-bundle";
import { ConfigButton } from "./SettingsUi";

interface Props {
  /** Lets the host settings dialog stay up while a signed update is downloading/installing. */
  onBusyChange?: (busy: boolean) => void;
}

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

interface ComponentCheckState {
  current: string | null;
  latest: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  error: string | null;
}

interface UpstreamSnapshot {
  piCore: ComponentCheckState;
  piWeb: ComponentCheckState;
  runtimeAvailable: string | null;
  checked: boolean;
}

const PI_CORE_PACKAGE_URL = "https://www.npmjs.com/package/@earendil-works/pi-coding-agent";
const PI_WEB_RELEASES_URL = "https://github.com/agegr/pi-web/releases";

function initialPiCoreVersion(): string | null {
  const envVersion = process.env.NEXT_PUBLIC_PI_VERSION?.trim();
  return envVersion && envVersion !== "unknown" ? envVersion : null;
}

function initialPiWebVersion(): string | null {
  const envVersion = process.env.NEXT_PUBLIC_APP_VERSION?.trim();
  return envVersion && envVersion !== "0.0.0" ? envVersion : null;
}

// Keep the last upstream check result for the life of the page so reopening
// Settings shows Pi core and pi-web status immediately without re-hitting npm.
let cachedUpstream: UpstreamSnapshot | null = null;
let initialUpstreamCheckStarted = false;

function createInitialUpstream(): UpstreamSnapshot {
  if (cachedUpstream) return cachedUpstream;
  return {
    piCore: {
      current: initialPiCoreVersion(),
      latest: null,
      updateAvailable: false,
      releaseUrl: PI_CORE_PACKAGE_URL,
      error: null,
    },
    piWeb: {
      current: initialPiWebVersion(),
      latest: null,
      updateAvailable: false,
      releaseUrl: PI_WEB_RELEASES_URL,
      error: null,
    },
    runtimeAvailable: null,
    checked: false,
  };
}

/**
 * "Version & Updates" for the packaged desktop distribution and its bundled
 * upstream engines (Pi core + pi-web).
 *
 * - DartBin Pi app updates are backed by the Rust ed25519-signed version.json
 *   updater (`check_update`, `download_update`, `install_update`).
 * - Pi core (`@earendil-works/pi-coding-agent`) checks npm via `/api/versions?check=1`
 *   and also checks signed desktop Pi runtime releases when running in Tauri.
 * - pi-web (`@agegr/pi-web`) checks npm via `/api/app-update`.
 */
export function AppUpdatesSection({ onBusyChange }: Props) {
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith("zh");
  const {
    status,
    info,
    engine,
    progress,
    error,
    manualMessage,
    checkUpdate,
    startDownload,
    installUpdate,
    openModal,
  } = useAppUpdater();

  const desktop = isTauriDesktop();
  const [upstream, setUpstream] = useState<UpstreamSnapshot>(createInitialUpstream);
  const [checkingUpstream, setCheckingUpstream] = useState(false);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState<"install" | "restart" | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const busy =
    status === "checking" ||
    status === "downloading" ||
    status === "installing" ||
    runtimeBusy !== null;

  useEffect(() => {
    onBusyChange?.(busy);
    return () => {
      if (busy) onBusyChange?.(false);
    };
  }, [busy, onBusyChange]);

  useEffect(() => {
    if (!desktop) return;
    let mounted = true;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<RuntimeStatus>("pi_runtime_status"))
      .then((value) => {
        if (!mounted) return;
        setRuntimeStatus(value);
        setUpstream((prev) => {
          const next: UpstreamSnapshot = {
            ...prev,
            piCore: {
              ...prev.piCore,
              current: value.version || prev.piCore.current,
              updateAvailable: Boolean(
                prev.piCore.latest && (value.version || prev.piCore.current) &&
                isNewerStableVersion(prev.piCore.latest, value.version || prev.piCore.current || ""),
              ),
            },
          };
          cachedUpstream = next;
          return next;
        });
      })
      .catch(() => {});
    return () => { mounted = false; };
  }, [desktop]);

  const checkUpstreamComponents = useCallback(async (forceRefresh = false) => {
    setCheckingUpstream(true);
    setRuntimeError(null);
    try {
      const [piResult, piWebResult, runtimeResult] = await Promise.all([
        fetch("/api/versions?check=1", { cache: "no-store" })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return response.json() as Promise<{
              piCore?: string | null;
              piWeb?: string | null;
              latest?: string | null;
              error?: string | null;
            }>;
          })
          .then((data) => ({ ok: true as const, data }))
          .catch((cause) => ({
            ok: false as const,
            error: cause instanceof Error ? cause.message : String(cause),
          })),
        fetch(forceRefresh ? "/api/app-update?refresh=1" : "/api/app-update", { cache: "no-store" })
          .then(async (response) => {
            const payload = await response.json().catch(() => ({})) as Partial<AppUpdateResponse> & { error?: string };
            if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
            return payload as AppUpdateResponse;
          })
          .then((data) => ({ ok: true as const, data }))
          .catch((cause) => ({
            ok: false as const,
            error: cause instanceof Error ? cause.message : String(cause),
          })),
        desktop
          ? import("@tauri-apps/api/core")
              .then(({ invoke }) => invoke<string | null>("pi_runtime_check"))
              .catch(() => null)
          : Promise.resolve<string | null>(null),
      ]);

      setUpstream((prev) => {
        const piCurrent =
          (piResult.ok ? piResult.data.piCore : null) ??
          runtimeStatus?.version ??
          prev.piCore.current ??
          initialPiCoreVersion();
        const piLatest = piResult.ok ? (piResult.data.latest ?? null) : null;
        const piError = piResult.ok ? (piResult.data.error ?? null) : piResult.error;
        const piUpdateAvailable = Boolean(
          piLatest && piCurrent && isNewerStableVersion(piLatest, piCurrent),
        );

        const piWebCurrent =
          (piWebResult.ok && piWebResult.data.currentVersion && piWebResult.data.currentVersion !== "0.0.0"
            ? piWebResult.data.currentVersion
            : null) ??
          (piResult.ok ? piResult.data.piWeb : null) ??
          prev.piWeb.current ??
          initialPiWebVersion();
        const piWebLatest = piWebResult.ok ? (piWebResult.data.latestVersion || null) : null;
        const piWebError = piWebResult.ok ? null : piWebResult.error;
        const piWebUpdateAvailable = Boolean(
          piWebResult.ok && (
            piWebResult.data.updateAvailable ||
            (piWebLatest && piWebCurrent && isNewerStableVersion(piWebLatest, piWebCurrent))
          ),
        );
        const piWebReleaseUrl =
          (piWebResult.ok && piWebResult.data.releaseUrl) || PI_WEB_RELEASES_URL;

        const next: UpstreamSnapshot = {
          piCore: {
            current: piCurrent,
            latest: piLatest,
            updateAvailable: piUpdateAvailable,
            releaseUrl: PI_CORE_PACKAGE_URL,
            error: piError,
          },
          piWeb: {
            current: piWebCurrent,
            latest: piWebLatest,
            updateAvailable: piWebUpdateAvailable,
            releaseUrl: piWebReleaseUrl,
            error: piWebError,
          },
          runtimeAvailable: runtimeResult ?? prev.runtimeAvailable,
          checked: true,
        };
        cachedUpstream = next;
        return next;
      });
    } finally {
      setCheckingUpstream(false);
    }
  }, [desktop, runtimeStatus?.version]);

  // Populate upstream component versions once per page session on first visit.
  useEffect(() => {
    if (cachedUpstream?.checked || initialUpstreamCheckStarted) return;
    initialUpstreamCheckStarted = true;
    void checkUpstreamComponents(false);
  }, [checkUpstreamComponents]);

  const handleCheckAll = async () => {
    await Promise.all([
      desktop ? checkUpdate(true) : Promise.resolve(),
      checkUpstreamComponents(true),
    ]);
  };

  const handleInstallRuntime = async () => {
    const version = upstream.runtimeAvailable;
    if (!version) return;
    setRuntimeError(null);
    setRuntimeBusy("install");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const pending = await invoke<string>("pi_runtime_install", { version });
      setRuntimeStatus((current) => current && { ...current, pending });
      setUpstream((prev) => {
        const next = { ...prev, runtimeAvailable: null };
        cachedUpstream = next;
        return next;
      });
    } catch (cause) {
      setRuntimeError(String(cause));
    } finally {
      setRuntimeBusy(null);
    }
  };

  const handleRestartRuntime = async () => {
    if (!window.confirm(t("piRuntime.restartConfirm"))) return;
    setRuntimeError(null);
    setRuntimeBusy("restart");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("pi_runtime_restart");
    } catch (cause) {
      setRuntimeError(String(cause));
      setRuntimeBusy(null);
    }
  };

  const currentVersion = info?.current || APP_VERSION;
  const currentVersionText = `v${currentVersion === APP_VERSION ? APP_VERSION_DISPLAY : currentVersion}`;
  const updateAvailable = Boolean(info?.has_update);
  const latestHref = info?.page || APP_RELEASES_URL;
  const latestReleaseText = status === "checking"
    ? "…"
    : info?.latest
      ? `v${info.latest}`
      : currentVersionText;

  const statusText = !desktop
    ? (isZh ? "仅桌面端支持自动更新" : "Desktop app only")
    : status === "checking"
      ? t("appSettings.checkingReleases")
      : status === "downloading"
        ? (isZh ? `正在下载 ${progress}%` : `Downloading ${progress}%`)
        : status === "ready"
          ? (isZh ? "已就绪，待安装" : "Ready to install")
          : status === "installing"
            ? t("appSettings.installing")
            : status === "manual"
              ? (isZh ? "已打开安装包" : "Installer opened")
              : status === "error"
                ? t("appSettings.checkFailed")
                : updateAvailable
                  ? t("appSettings.updateAvailable")
                  : status === "up-to-date"
                    ? t("appSettings.upToDate")
                    : (isZh ? "点击检查更新" : "Click to check");

  const anyComponentUpdate = upstream.piCore.updateAvailable || upstream.piWeb.updateAvailable;
  const anyComponentError = Boolean(upstream.piCore.error || upstream.piWeb.error);
  const componentsStatusText = checkingUpstream
    ? (isZh ? "正在检查组件版本…" : "Checking components…")
    : anyComponentUpdate
      ? (isZh ? "上游有新版本" : "Upstream update available")
      : anyComponentError
        ? (isZh ? "部分检查失败" : "Check failed")
        : upstream.checked
          ? t("appSettings.upToDate")
          : (isZh ? "点击检查上游版本" : "Click to check");

  const renderComponentValue = (
    component: ComponentCheckState,
    fallbackHref: string,
  ) => {
    const currentLabel = component.current ? `v${component.current}` : (isZh ? "未知" : "unknown");
    const href = component.releaseUrl || fallbackHref;
    return (
      <>
        <span>{currentLabel}</span>
        {checkingUpstream && !component.latest ? (
          <span className="settings-update-component-meta">· …</span>
        ) : component.updateAvailable && component.latest ? (
          <>
            <span className="settings-update-component-arrow" aria-hidden="true">→</span>
            <a
              href={href}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleExternalLinkClick(event, href)}
            >
              v{component.latest} <span aria-hidden="true">↗</span>
            </a>
            <span className="settings-update-badge">
              {isZh ? "有新版本" : "Update"}
            </span>
          </>
        ) : component.latest ? (
          <span className="settings-update-component-meta is-ok">
            · {isZh ? "已是最新" : "Up to date"}
            {component.current && component.latest !== component.current ? ` (v${component.latest})` : ""}
          </span>
        ) : component.error ? (
          <span className="settings-update-error" title={component.error}>
            {isZh ? "检查失败" : "Check failed"}
          </span>
        ) : null}
      </>
    );
  };

  return (
    <section className="settings-general-section settings-updates">
      <h3 className="settings-general-heading">{t("appSettings.updatesSection")}</h3>
      <div className="settings-update-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row">
            <dt>{t("appSettings.currentVersion")}</dt>
            <dd>{currentVersionText}</dd>
          </div>
          <div className="settings-update-row">
            <dt>{t("appSettings.latestRelease")}</dt>
            <dd className={updateAvailable ? "is-latest" : undefined}>
              <a
                href={latestHref}
                target="_blank"
                rel="noreferrer"
                title={t("appSettings.openRelease")}
                onClick={(event) => handleExternalLinkClick(event, latestHref)}
              >
                {latestReleaseText} <span aria-hidden="true">↗</span>
              </a>
              {updateAvailable && (
                <span className="settings-update-badge">{t("appSettings.upgradeAvailable")}</span>
              )}
              {updateAvailable && info?.package?.size ? (
                <span style={{ marginLeft: 6, opacity: 0.7, fontSize: 12 }}>
                  ({formatBytes(info.package.size)})
                </span>
              ) : null}
            </dd>
          </div>
          {info?.notes && updateAvailable && (
            <div className="settings-update-row">
              <dt>{t("appSettings.releaseHighlights")}</dt>
              <dd className="settings-update-summary">{info.notes}</dd>
            </div>
          )}
        </dl>
        <div className="settings-update-side">
          <span className="settings-update-status" role="status">{statusText}</span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
            <ConfigButton
              variant="secondary"
              disabled={busy || checkingUpstream}
              onClick={() => void handleCheckAll()}
            >
              {status === "checking" || checkingUpstream
                ? (isZh ? "检查中…" : "Checking…")
                : (isZh ? "检查更新" : "Check for Updates")}
            </ConfigButton>
            {desktop && status === "ready" ? (
              <ConfigButton variant="primary" onClick={() => void installUpdate()}>
                {isZh ? "立即安装" : "Install Now"}
              </ConfigButton>
            ) : desktop && updateAvailable && status !== "downloading" && status !== "installing" ? (
              <ConfigButton
                variant="primary"
                onClick={() => {
                  openModal();
                  if (info?.package?.url || engine === "tauri") void startDownload();
                }}
              >
                {isZh ? "立即更新" : "Update Now"}
              </ConfigButton>
            ) : null}
          </div>
        </div>
      </div>

      <div className="settings-update-card settings-update-components-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row">
            <dt>{isZh ? "Pi 核心" : "Pi core"}</dt>
            <dd className={upstream.piCore.updateAvailable ? "is-latest" : undefined}>
              {renderComponentValue(upstream.piCore, PI_CORE_PACKAGE_URL)}
            </dd>
          </div>
          <div className="settings-update-row">
            <dt>pi-web</dt>
            <dd className={upstream.piWeb.updateAvailable ? "is-latest" : undefined}>
              {renderComponentValue(upstream.piWeb, PI_WEB_RELEASES_URL)}
            </dd>
          </div>
        </dl>
        <div className="settings-update-side">
          <span className="settings-update-status" role="status">{componentsStatusText}</span>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
            <ConfigButton
              variant="secondary"
              disabled={checkingUpstream || runtimeBusy !== null}
              onClick={() => void checkUpstreamComponents(true)}
            >
              {checkingUpstream
                ? (isZh ? "检查中…" : "Checking…")
                : (isZh ? "检查组件版本" : "Check Components")}
            </ConfigButton>
            {desktop && runtimeStatus?.pending && runtimeStatus.canRestart && (
              <ConfigButton
                variant="primary"
                disabled={runtimeBusy !== null}
                onClick={() => void handleRestartRuntime()}
              >
                {runtimeBusy === "restart" ? t("piRuntime.restarting") : t("piRuntime.restart")}
              </ConfigButton>
            )}
            {desktop && upstream.runtimeAvailable && !runtimeStatus?.pending && (
              <ConfigButton
                variant="primary"
                disabled={runtimeBusy !== null}
                onClick={() => void handleInstallRuntime()}
              >
                {t("piRuntime.install", { version: formatRuntimeBundleLabel(upstream.runtimeAvailable) })}
              </ConfigButton>
            )}
          </div>
        </div>
      </div>

      {(runtimeBusy === "install" || runtimeStatus?.pending || runtimeStatus?.recovered) && (
        <p className="settings-general-description settings-updates-note" role="status">
          {runtimeBusy === "install"
            ? t("piRuntime.installing")
            : runtimeStatus?.pending
              ? t(
                  runtimeStatus.canRestart ? "piRuntime.pending" : "piRuntime.pendingManual",
                  { version: formatRuntimeBundleLabel(runtimeStatus.pending) },
                )
              : t("piRuntime.recovered")}
        </p>
      )}
      {manualMessage && (
        <p className="settings-general-description settings-updates-note" role="status">
          {manualMessage}
        </p>
      )}
      {(error || runtimeError) && (
        <p role="alert" className="settings-general-error">
          {error || runtimeError}
          {error && (
            <a
              className="settings-updates-release-link"
              href={latestHref}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => handleExternalLinkClick(event, latestHref)}
            >
              {isZh ? "前往官网下载 ↗" : t("appSettings.openRelease")}
            </a>
          )}
        </p>
      )}
    </section>
  );
}
