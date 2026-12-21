"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { Locale } from "@/lib/i18n/types";
import type { DiscoveredModel } from "@/lib/model-discovery";
import { readJsonOrThrow } from "@/lib/fetch-json";
import { errorMessage } from "@/lib/errors";
import { ConfigButton } from "../SettingsUi";

export { mergeDiscoveredModelNames } from "@/lib/dartbin/model-display-name";

const MODELS_REFRESHED_EVENT = "dartbin:models-refreshed";

interface RefreshApiResponse {
  completed?: boolean;
  changed?: boolean;
  reason?: "offline" | "runtime";
  customAdded?: number;
  customProvidersChecked?: number;
  customProvidersSucceeded?: number;
  revision?: number;
}

interface RefreshStatusResponse {
  running?: boolean;
  revision?: number;
  changed?: boolean;
  completedOnce?: boolean;
}

interface CopyStrings {
  refreshAll: string;
  refreshingAll: string;
  refreshProvider: string;
  refreshingProvider: string;
  updatedWithCount: (n: number) => string;
  updated: string;
  upToDate: string;
  offline: string;
  partialOrFailed: string;
}

const COPY: Partial<Record<Locale, CopyStrings>> & { en: CopyStrings } = {
  ru: {
    refreshAll: "Обновить модели всех провайдеров",
    refreshingAll: "Обновление моделей…",
    refreshProvider: "Обновить модели",
    refreshingProvider: "Обновление…",
    updatedWithCount: (n) => `Список моделей обновлён (+${n})`,
    updated: "Список моделей обновлён",
    upToDate: "Список моделей уже актуален",
    offline: "Офлайн-режим — обновление недоступно",
    partialOrFailed: "Не удалось подключиться к части провайдеров",
  },
  "zh-CN": {
    refreshAll: "刷新全部提供商模型",
    refreshingAll: "正在刷新全部模型…",
    refreshProvider: "刷新模型",
    refreshingProvider: "刷新中…",
    updatedWithCount: (n) => `已刷新模型列表（新增 ${n} 个模型）`,
    updated: "已刷新并更新模型列表",
    upToDate: "已刷新，当前已是最新模型列表",
    offline: "当前处于离线模式，无法联网刷新",
    partialOrFailed: "部分提供商连接超时或无法访问",
  },
  "zh-TW": {
    refreshAll: "重新整理全部提供商模型",
    refreshingAll: "正在重新整理模型…",
    refreshProvider: "重新整理模型",
    refreshingProvider: "整理中…",
    updatedWithCount: (n) => `已更新模型列表（新增 ${n} 個模型）`,
    updated: "已重新整理並更新模型列表",
    upToDate: "已重新整理，目前已是最新列表",
    offline: "目前處於離線模式，無法連線重新整理",
    partialOrFailed: "部分提供商連線逾時或無法存取",
  },
  ko: {
    refreshAll: "모든 프로바이더 모델 새로고침",
    refreshingAll: "모델 새로고침 중…",
    refreshProvider: "모델 새로고침",
    refreshingProvider: "새로고침 중…",
    updatedWithCount: (n) => `모델 목록 업데이트됨 (+${n}개 추가)`,
    updated: "모델 목록이 업데이트되었습니다",
    upToDate: "이미 최신 모델 목록입니다",
    offline: "오프라인 모드에서는 새로고침할 수 없습니다",
    partialOrFailed: "일부 프로바이더에 연결할 수 없습니다",
  },
  en: {
    refreshAll: "Refresh all provider models",
    refreshingAll: "Refreshing models…",
    refreshProvider: "Refresh models",
    refreshingProvider: "Refreshing…",
    updatedWithCount: (n) => `Models refreshed (+${n} new)`,
    updated: "Model list refreshed and updated",
    upToDate: "Up to date — no new models found",
    offline: "Offline mode — cannot refresh remote catalogs",
    partialOrFailed: "Could not reach one or more provider endpoints",
  },
};

export function notifyModelsCatalogRefreshed(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(MODELS_REFRESHED_EVENT));
}

/**
 * Watches the server's background startup refresh (and any manual refresh in
 * Settings -> Models) so `AppShell` bumps `modelsRefreshKey` and `ModelSelector`
 * immediately picks up newly discovered models without requiring a page reload.
 */
export function useStartupModelRefreshSync(onModelsChanged: () => void): void {
  const callbackRef = useRef(onModelsChanged);
  callbackRef.current = onModelsChanged;

  useEffect(() => {
    const onManualRefresh = () => callbackRef.current();
    window.addEventListener(MODELS_REFRESHED_EVENT, onManualRefresh);

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let baselineRevision: number | null = null;

    const poll = async () => {
      if (cancelled) return;
      attempts += 1;
      try {
        const res = await fetch("/api/models/refresh", { cache: "no-store" });
        if (!res.ok || cancelled) return;
        const status = (await res.json()) as RefreshStatusResponse;
        const rev = status.revision ?? 0;

        if (baselineRevision === null) {
          baselineRevision = rev;
          if (!status.running && status.completedOnce && status.changed) {
            callbackRef.current();
            return;
          }
        }

        if (status.running && attempts < 22) {
          timer = setTimeout(() => void poll(), attempts <= 4 ? 700 : 1300);
          return;
        }

        if (rev > (baselineRevision ?? 0) || status.changed) {
          callbackRef.current();
        }
      } catch {
        // Best-effort startup sync.
      }
    };

    void poll();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener(MODELS_REFRESHED_EVENT, onManualRefresh);
    };
  }, []);
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? "animate-spin" : undefined}
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <polyline points="21 3 21 9 15 9" />
    </svg>
  );
}

/**
 * Sidebar-wide "Refresh all provider models" action for `ModelsConfig.tsx`.
 */
export function AllProvidersRefreshAction({
  dirty,
  disabled,
  onReloadModelsConfig,
  onRefreshProviders,
}: {
  dirty: boolean;
  disabled?: boolean;
  onReloadModelsConfig: () => Promise<void> | void;
  onRefreshProviders: () => void;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [isWarning, setIsWarning] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleClick = useCallback(async () => {
    if (busy || disabled) return;
    setBusy(true);
    setStatusText(null);
    setIsWarning(false);
    try {
      const res = await fetch("/api/models/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const data = await readJsonOrThrow<RefreshApiResponse>(res);
      if (!dirty) {
        await onReloadModelsConfig();
      }
      onRefreshProviders();
      notifyModelsCatalogRefreshed();

      if (data.reason === "offline") {
        setIsWarning(true);
        setStatusText(copy.offline);
      } else if ((data.customAdded ?? 0) > 0) {
        setStatusText(copy.updatedWithCount(data.customAdded!));
      } else if (data.changed) {
        setStatusText(copy.updated);
      } else if (!data.completed) {
        setIsWarning(true);
        setStatusText(copy.partialOrFailed);
      } else {
        setStatusText(copy.upToDate);
      }
    } catch (error) {
      setIsWarning(true);
      setStatusText(errorMessage(error));
    } finally {
      setBusy(false);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setStatusText(null), 4000);
    }
  }, [busy, copy, dirty, disabled, onRefreshProviders, onReloadModelsConfig]);

  return (
    <div className="db-models-refresh-all-wrap">
      {statusText && (
        <div
          role="status"
          className={`db-models-refresh-note${isWarning ? " is-warning" : ""}`}
        >
          {statusText}
        </div>
      )}
      <div className="config-list-action">
        <button
          type="button"
          className="config-list-action-button"
          disabled={busy || disabled}
          onClick={() => void handleClick()}
        >
          <span className="db-models-refresh-btn-inner">
            <RefreshIcon spinning={busy} />
            <span>{busy ? copy.refreshingAll : copy.refreshAll}</span>
          </span>
        </button>
      </div>
    </div>
  );
}

/**
 * Header-level "Refresh models" button for an OAuth or API-Key provider detail pane.
 */
export function ManagedProviderRefreshButton({
  providerId,
  disabled,
  onRefreshed,
}: {
  providerId: string;
  disabled?: boolean;
  onRefreshed: () => void;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; warn?: boolean } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setFeedback(null);
  }, [providerId]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleRefresh = useCallback(async () => {
    if (busy || disabled) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/models/refresh", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: providerId }),
      });
      const data = await readJsonOrThrow<RefreshApiResponse>(res);
      onRefreshed();
      notifyModelsCatalogRefreshed();
      if (data.reason === "offline") {
        setFeedback({ text: copy.offline, warn: true });
      } else if (!data.completed) {
        setFeedback({ text: copy.partialOrFailed, warn: true });
      } else if (data.changed) {
        setFeedback({ text: copy.updated });
      } else {
        setFeedback({ text: copy.upToDate });
      }
    } catch (error) {
      setFeedback({ text: errorMessage(error), warn: true });
    } finally {
      setBusy(false);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setFeedback(null), 3500);
    }
  }, [busy, copy, disabled, onRefreshed, providerId]);

  return (
    <>
      {feedback && (
        <span className={`db-models-inline-feedback${feedback.warn ? " is-warning" : ""}`} role="status">
          {feedback.text}
        </span>
      )}
      <ConfigButton size="small" disabled={busy || disabled} onClick={() => void handleRefresh()}>
        <span className="db-models-refresh-btn-inner">
          <RefreshIcon spinning={busy} />
          <span>{busy ? copy.refreshingProvider : copy.refreshProvider}</span>
        </span>
      </ConfigButton>
    </>
  );
}

/**
 * Header-level "Refresh models" button for a custom `models.json` provider detail pane:
 * queries `/api/models-config/discover` with the current form config, merges any new
 * models directly into the provider, and if the provider is already saved on disk
 * with no conflicting draft edits, persists immediately via `/api/models/refresh`.
 */
export function CustomProviderRefreshButton({
  providerName,
  provider,
  existingModelIds,
  canPersistImmediately,
  onSyncModels,
  onPersisted,
}: {
  providerName: string;
  provider: Record<string, unknown>;
  existingModelIds: ReadonlySet<string>;
  canPersistImmediately: boolean;
  onSyncModels: (discovered: DiscoveredModel[]) => void;
  onPersisted: () => void;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; warn?: boolean } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setFeedback(null);
  }, [providerName]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const handleRefresh = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (canPersistImmediately) {
        const res = await fetch("/api/models/refresh", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ provider: providerName }),
        });
        const data = await readJsonOrThrow<RefreshApiResponse>(res);
        onPersisted();
        notifyModelsCatalogRefreshed();
        if (data.reason === "offline") {
          setFeedback({ text: copy.offline, warn: true });
        } else if (!data.completed) {
          setFeedback({ text: copy.partialOrFailed, warn: true });
        } else if ((data.customAdded ?? 0) > 0) {
          setFeedback({ text: copy.updatedWithCount(data.customAdded!) });
        } else if (data.changed) {
          setFeedback({ text: copy.updated });
        } else {
          setFeedback({ text: copy.upToDate });
        }
      } else {
        const res = await fetch("/api/models-config/discover", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ providerName, provider: { ...provider, models: undefined } }),
        });
        const data = await readJsonOrThrow<{ models?: DiscoveredModel[] }>(res);
        const list = data.models ?? [];
        const added = list.filter((m) => !existingModelIds.has(m.id)).length;
        if (list.length > 0) {
          onSyncModels(list);
        }
        setFeedback({
          text: added > 0 ? copy.updatedWithCount(added) : copy.upToDate,
        });
      }
    } catch (error) {
      setFeedback({ text: errorMessage(error), warn: true });
    } finally {
      setBusy(false);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setFeedback(null), 4000);
    }
  }, [busy, canPersistImmediately, copy, existingModelIds, onPersisted, onSyncModels, provider, providerName]);

  return (
    <>
      {feedback && (
        <span className={`db-models-inline-feedback${feedback.warn ? " is-warning" : ""}`} role="status">
          {feedback.text}
        </span>
      )}
      <ConfigButton size="small" disabled={busy} onClick={() => void handleRefresh()}>
        <span className="db-models-refresh-btn-inner">
          <RefreshIcon spinning={busy} />
          <span>{busy ? copy.refreshingProvider : copy.refreshProvider}</span>
        </span>
      </ConfigButton>
    </>
  );
}
