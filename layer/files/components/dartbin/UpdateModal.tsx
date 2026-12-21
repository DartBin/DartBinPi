"use client";

import { useEffect } from "react";
import { useI18n } from "@/hooks/useI18n";
import { PRODUCT_NAME } from "@/lib/branding";
import { handleExternalLinkClick } from "@/lib/desktop-native";
import { isTauriDesktop } from "@/lib/desktop-updater";
import {
  DOWNLOAD_PAGE_FALLBACK,
  formatBytes,
  formatSpeed,
} from "@/lib/dartbin/app-updater";
import { useAppUpdater } from "@/lib/dartbin/use-app-updater";
import { ConfigButton } from "../SettingsUi";
import "./update-modal.css";

const STARTUP_CHECK_DELAY_MS = 3_000;

export function UpdateModal() {
  const { locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith("zh");
  const {
    status,
    info,
    engine,
    fallbackReason,
    modalOpen,
    progress,
    downloaded,
    total,
    speed,
    error,
    manualMessage,
    installMessage,
    startDownload,
    cancelDownload,
    installUpdate,
    dismissModal,
    runStartupCheckOnce,
  } = useAppUpdater();

  useEffect(() => {
    if (!isTauriDesktop()) return;
    const timer = window.setTimeout(() => {
      runStartupCheckOnce();
    }, STARTUP_CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [runStartupCheckOnce]);

  useEffect(() => {
    if (!modalOpen || info?.mandatory) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        dismissModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalOpen, info?.mandatory, dismissModal]);

  if (!modalOpen || !info) return null;

  const mandatory = Boolean(info.mandatory);
  const canDismiss = !mandatory && status !== "downloading" && status !== "installing";
  const downloadPage = info.page || DOWNLOAD_PAGE_FALLBACK;
  const isNativeEngine = engine === "tauri";
  const canDownload = Boolean(info.package?.url || isNativeEngine);

  const title = mandatory
    ? (isZh ? `需要更新 ${PRODUCT_NAME}` : `Update Required for ${PRODUCT_NAME}`)
    : (isZh ? `发现新版本 ${PRODUCT_NAME}` : `New ${PRODUCT_NAME} Update Available`);

  return (
    <div
      className="dartbin-update-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="dartbin-update-title"
      onClick={(event) => {
        if (event.target === event.currentTarget && canDismiss) {
          dismissModal();
        }
      }}
    >
      <div className="dartbin-update-dialog">
        <div className="dartbin-update-header">
          <div>
            <h2 id="dartbin-update-title" className="dartbin-update-title">
              {title}
            </h2>
            <p className="dartbin-update-versions">
              <span>v{info.current}</span>
              <span aria-hidden="true">→</span>
              <strong>v{info.latest}</strong>
              {info.package?.size ? <span>({formatBytes(info.package.size)})</span> : null}
              <span className="dartbin-update-badge">
                {isNativeEngine
                  ? (isZh ? "原生原地更新" : "In-place update")
                  : (isZh ? "签名安装包" : "Signed installer")}
              </span>
              {mandatory && (
                <span className="dartbin-update-badge is-mandatory">
                  {isZh ? "必须更新" : "Required"}
                </span>
              )}
            </p>
          </div>
          {canDismiss && (
            <button
              type="button"
              className="dartbin-update-close"
              aria-label={isZh ? "稍后更新" : "Later"}
              onClick={dismissModal}
            >
              ×
            </button>
          )}
        </div>

        {info.notes && <div className="dartbin-update-notes">{info.notes}</div>}

        {status === "downloading" && (
          <div className="dartbin-update-progress-wrap">
            <div className="dartbin-update-progress-bar">
              <div
                className="dartbin-update-progress-fill"
                style={{ width: `${Math.max(2, progress)}%` }}
              />
            </div>
            <div className="dartbin-update-progress-meta">
              <span>
                {formatBytes(downloaded)}
                {total > 0 ? ` / ${formatBytes(total)}` : ""}
                {total > 0 ? ` (${progress}%)` : ""}
              </span>
              <span>{formatSpeed(speed)}</span>
            </div>
          </div>
        )}

        {fallbackReason && !error && (
          <p className="dartbin-update-message" role="status">
            {isZh
              ? "原生静默更新暂不可用，已自动降级为签名安装包更新方式。"
              : "Native in-place update unavailable; automatically switched to the signed installer fallback."}
          </p>
        )}

        {status === "ready" && (
          <p className="dartbin-update-message" role="status">
            {isNativeEngine
              ? (isZh
                  ? "更新包已下载并完成签名校验，点击下方按钮立即原地安装并自动重启。"
                  : "Update downloaded and signature verified. Click below to install in-place and restart.")
              : (isZh
                  ? "安装包已下载并完成 SHA-256 完整性校验，点击下方按钮立即安装。"
                  : "Installer downloaded and SHA-256 verified. Click below to install.")}
          </p>
        )}

        {status === "installing" && (
          <p className="dartbin-update-message" role="status">
            {installMessage || (isZh ? "正在安装更新…" : "Installing update…")}
          </p>
        )}

        {status === "manual" && manualMessage && (
          <p className="dartbin-update-message" role="status">
            {manualMessage}
          </p>
        )}

        {error && (
          <p className="dartbin-update-message is-error" role="alert">
            {error}
          </p>
        )}

        <div className="dartbin-update-footer">
          <a
            href={downloadPage}
            target="_blank"
            rel="noreferrer"
            className="dartbin-update-link"
            onClick={(event) => handleExternalLinkClick(event, downloadPage)}
          >
            {isZh ? "前往官网下载 ↗" : "Download from website ↗"}
          </a>

          <div className="dartbin-update-actions">
            {status === "downloading" ? (
              <ConfigButton variant="secondary" onClick={() => void cancelDownload()}>
                {isZh ? "取消下载" : "Cancel"}
              </ConfigButton>
            ) : (
              <>
                {canDismiss && (
                  <ConfigButton variant="secondary" onClick={dismissModal}>
                    {isZh ? "稍后" : "Later"}
                  </ConfigButton>
                )}

                {status === "ready" && (
                  <ConfigButton variant="primary" onClick={() => void installUpdate()}>
                    {isNativeEngine
                      ? (isZh ? "立即安装并重启" : "Install & Restart")
                      : (isZh ? "立即安装" : "Install Now")}
                  </ConfigButton>
                )}

                {(status === "available" || status === "error") && canDownload && (
                  <ConfigButton variant="primary" onClick={() => void startDownload()}>
                    {status === "error"
                      ? (isZh ? "重试下载" : "Retry Download")
                      : (isZh ? "立即更新" : "Download Update")}
                  </ConfigButton>
                )}

                {status === "manual" && canDismiss && (
                  <ConfigButton variant="primary" onClick={dismissModal}>
                    {isZh ? "知道了" : "Got It"}
                  </ConfigButton>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
