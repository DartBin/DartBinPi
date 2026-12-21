"use client";

import { APP_PREF_KEYS, getPrefBool } from "../app-prefs";
import { shouldShowBrowserNotification, showBrowserNotification } from "../browser-notifications";
import { isTauriDesktop } from "../desktop-updater";
import type { Locale } from "../i18n/types";
import { setupPushSubscription } from "../push-client";
import type { SessionInfo } from "../types";

interface TaskNotificationCopy {
  taskFinished: string;
  taskFailedTitle: (name: string) => string;
  taskFailedBody: (detail?: string) => string;
  backgroundDoneBody: (project: string) => string;
  defaultSessionName: string;
}

const COPY: Partial<Record<Locale, TaskNotificationCopy>> & { en: TaskNotificationCopy } = {
  "zh-CN": {
    taskFinished: "后台任务已完成，点击返回查看结果",
    taskFailedTitle: (name) => `${name} · 执行出错`,
    taskFailedBody: (detail) => (detail ? `任务中断：${detail}` : "任务执行过程中遇到错误，点击查看详情"),
    backgroundDoneBody: (project) => (project ? `[${project}] 后台会话已完成` : "后台会话已完成"),
    defaultSessionName: "DartBin Pi 会话",
  },
  "zh-TW": {
    taskFinished: "背景任務已完成，點擊返回查看結果",
    taskFailedTitle: (name) => `${name} · 執行出錯`,
    taskFailedBody: (detail) => (detail ? `任務中斷：${detail}` : "任務執行過程中遇到錯誤，點擊查看詳情"),
    backgroundDoneBody: (project) => (project ? `[${project}] 背景工作階段已完成` : "背景工作階段已完成"),
    defaultSessionName: "DartBin Pi 工作階段",
  },
  ko: {
    taskFinished: "백그라운드 작업이 완료되었습니다. 클릭하여 확인하세요.",
    taskFailedTitle: (name) => `${name} · 오류 발생`,
    taskFailedBody: (detail) => (detail ? `작업 중단: ${detail}` : "작업 중 오류가 발생했습니다."),
    backgroundDoneBody: (project) => (project ? `[${project}] 백그라운드 세션 완료` : "백그라운드 세션 완료"),
    defaultSessionName: "DartBin Pi 세션",
  },
  en: {
    taskFinished: "Background task finished — click to review",
    taskFailedTitle: (name) => `${name} · Error`,
    taskFailedBody: (detail) => (detail ? `Stopped with error: ${detail}` : "Task encountered an error — click to inspect"),
    backgroundDoneBody: (project) => (project ? `[${project}] Background session finished` : "Background session finished"),
    defaultSessionName: "DartBin Pi Session",
  },
};

let tauriWindowActive = true;
let windowTrackerInstalled = false;
let pendingNotificationClickHandler: (() => void) | null = null;
let notificationActionBound = false;

function ensureWindowActiveTracker(): void {
  if (windowTrackerInstalled || typeof window === "undefined") return;
  windowTrackerInstalled = true;
  const onNativeActive = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (typeof detail === "boolean") {
      tauriWindowActive = detail;
    }
  };
  window.addEventListener("dartbin:window-active", onNativeActive);
  window.addEventListener("focus", () => {
    tauriWindowActive = true;
  });
  window.addEventListener("blur", () => {
    // Ignore focus moving into child preview iframes while window stays visible.
    if (typeof document !== "undefined" && document.activeElement?.tagName === "IFRAME") return;
    tauriWindowActive = false;
  });
}

/**
 * Pure helper for tests and runtime: determines whether the app window is currently
 * hidden, minimized, or unfocused so background task notifications should fire.
 */
export function isAppWindowBackgrounded(
  docState?: Pick<Document, "visibilityState" | "hasFocus">,
  nativeActive: boolean = tauriWindowActive,
): boolean {
  ensureWindowActiveTracker();
  if (!nativeActive) return true;
  const doc = docState ?? (typeof document !== "undefined" ? document : undefined);
  if (!doc) return false;
  return shouldShowBrowserNotification(doc);
}

export function isTaskNotificationEnabled(): boolean {
  return getPrefBool(APP_PREF_KEYS.notifyOnComplete, true);
}

/**
 * Unhides (if hidden to Dock/tray via macOS red close button), unminimizes,
 * and brings the main Tauri desktop window to the foreground.
 */
export async function focusMainAppWindow(): Promise<void> {
  if (typeof window !== "undefined") {
    try {
      window.focus();
    } catch {
      // Ignore browser focus restrictions.
    }
  }
  if (!isTauriDesktop()) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("show_main_window_cmd");
    tauriWindowActive = true;
  } catch {
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      await win.show();
      await win.unminimize();
      await win.setFocus();
      tauriWindowActive = true;
    } catch {
      // Best-effort window focus.
    }
  }
}

async function bindTauriNotificationActionOnce(): Promise<void> {
  if (notificationActionBound || !isTauriDesktop()) return;
  notificationActionBound = true;
  try {
    const mod = (await import("@tauri-apps/plugin-notification")) as unknown as {
      onAction?: (cb: () => void) => Promise<unknown>;
    };
    if (typeof mod.onAction === "function") {
      await mod.onAction(() => {
        const fn = pendingNotificationClickHandler;
        void focusMainAppWindow();
        fn?.();
      });
    }
  } catch {
    // Older desktop builds or OS notification backends without action callbacks still deliver banners.
  }
}

/**
 * Inspects the tail of a session JSONL response payload to detect whether the latest
 * assistant turn terminated with an API/runtime error (`stopReason === "error"` or `errorMessage`).
 */
export function extractLatestTurnError(messages: readonly unknown[] | undefined | null): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (let i = messages.length - 1; i >= Math.max(0, messages.length - 4); i -= 1) {
    const msg = messages[i] as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
    } | null;
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") break;
    if (msg.role === "assistant") {
      if (typeof msg.errorMessage === "string" && msg.errorMessage.trim()) {
        return msg.errorMessage.trim().replace(/\s+/g, " ").slice(0, 110);
      }
      if (msg.stopReason === "error") {
        return "";
      }
      return null;
    }
  }
  return null;
}

export async function probeSessionLatestError(sessionId: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}?tail=6`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { messages?: unknown[] };
    return extractLatestTurnError(data.messages);
  } catch {
    return null;
  }
}

export function formatTaskOutcomeNotification(options: {
  locale: Locale;
  session: SessionInfo | null;
  fallbackTitle: string;
  fallbackBody: string;
  errorDetail: string | null;
  isBackgroundSession?: boolean;
}): { title: string; body: string } {
  const copy = COPY[options.locale] ?? COPY.en;
  const sessionTitle = options.session?.name?.trim() || options.fallbackTitle || copy.defaultSessionName;
  if (options.errorDetail !== null) {
    return {
      title: copy.taskFailedTitle(sessionTitle),
      body: copy.taskFailedBody(options.errorDetail || undefined),
    };
  }
  if (options.isBackgroundSession) {
    const rawCwd = options.session?.projectRoot ?? options.session?.cwd ?? "";
    const project = rawCwd.split(/[\\/]/).filter(Boolean).pop() ?? "";
    return {
      title: sessionTitle,
      body: copy.backgroundDoneBody(project),
    };
  }
  return {
    title: sessionTitle,
    body: options.fallbackBody || copy.taskFinished,
  };
}

export async function deliverSystemTaskNotification(options: {
  targetSession: SessionInfo | null;
  title: string;
  body: string;
  tag?: string;
  locale: Locale;
  onActivateSession: (session: SessionInfo | null) => void;
}): Promise<void> {
  if (!isTaskNotificationEnabled()) return;

  const activate = () => {
    void focusMainAppWindow();
    options.onActivateSession(options.targetSession);
  };
  pendingNotificationClickHandler = activate;

  if (isTauriDesktop()) {
    try {
      const {
        isPermissionGranted,
        requestPermission,
        sendNotification,
      } = await import("@tauri-apps/plugin-notification");
      let granted = await isPermissionGranted();
      if (!granted) {
        granted = (await requestPermission()) === "granted";
      }
      if (granted) {
        await bindTauriNotificationActionOnce();
        sendNotification({ title: options.title, body: options.body });
        return;
      }
    } catch {
      // Fall back to Web Notification below if Tauri plugin is unavailable.
    }
  }

  if (typeof window === "undefined" || !("Notification" in window)) return;

  const fireBrowser = () => {
    const sessionUrl = options.targetSession
      ? `/?session=${encodeURIComponent(options.targetSession.id)}`
      : "/";
    void showBrowserNotification({
      title: options.title,
      body: options.body,
      sessionUrl,
      tag: options.tag,
      onClick: activate,
    });
  };

  if (Notification.permission === "granted") {
    fireBrowser();
    void setupPushSubscription(options.locale);
  } else if (Notification.permission === "default") {
    void Notification.requestPermission().then((perm) => {
      if (perm === "granted") {
        fireBrowser();
        void setupPushSubscription(options.locale);
      }
    });
  }
}
