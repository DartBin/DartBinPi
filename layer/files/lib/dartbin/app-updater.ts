export type UpdaterEngine = "tauri" | "custom";

export interface UpdatePackage {
  kind: string;
  url: string;
  size: number;
  sha256: string;
  installer?: string;
}

/** Raw JSON returned by Rust `update::check_update` (`UpdateInfo`). */
export interface RawUpdateCheckResponse {
  has_update: boolean;
  mandatory?: boolean;
  latest_version?: string;
  current_version?: string;
  latest?: string;
  current?: string;
  notes?: string | null;
  page?: string | null;
  package?: {
    kind?: string;
    installer?: string;
    url: string;
    size?: number;
    sha256: string;
  } | null;
  engine?: string | null;
  fallback_reason?: string | null;
  portable?: boolean;
  error?: string | null;
}

export interface UpdateCheckResult {
  has_update: boolean;
  current: string;
  latest: string;
  mandatory: boolean;
  notes: string;
  page: string;
  package: UpdatePackage | null;
  engine: UpdaterEngine;
  fallbackReason: string | null;
  portable: boolean;
  error: string | null;
}

/** Matches Rust `upgrade::ProgressPayload` (`{ downloaded, total, percent, attempt }`). */
export interface DownloadProgressEvent {
  downloaded: number;
  total: number;
  percent?: number;
  attempt?: number;
  speed?: number;
}

/** Matches Rust `upgrade::DownloadOutcome` (or legacy raw string path). */
export type RawDownloadResponse =
  | string
  | {
      path: string;
      engine?: string | null;
      fallback_reason?: string | null;
    };

/** Matches Rust `upgrade::InstallOutcome`. */
export interface InstallResult {
  launched?: boolean;
  manual: boolean;
  message?: string | null;
  engine?: string | null;
  fallback_needed?: boolean;
  fallback_reason?: string | null;
}

export type UpdaterStatus =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "ready"
  | "installing"
  | "manual"
  | "error";

export interface UpdaterSnapshot {
  status: UpdaterStatus;
  info: UpdateCheckResult | null;
  engine: UpdaterEngine | null;
  fallbackReason: string | null;
  modalOpen: boolean;
  progress: number;
  downloaded: number;
  total: number;
  speed: number;
  filePath: string | null;
  error: string | null;
  manualMessage: string | null;
  installMessage: string | null;
  lastCheckedAt: number | null;
}

export const PENDING_UPDATE_STORAGE_KEY = "dartbin-pi.pending_update_version";
export const DOWNLOAD_PAGE_FALLBACK = "https://dartbin.online/dartbin-pi/download/";

export interface UpdaterRuntimeDeps {
  isDesktop: () => boolean;
  currentVersion: () => string;
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  listenProgress: (
    handler: (payload: DownloadProgressEvent) => void,
  ) => Promise<() => void>;
  storage?: {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
  } | null;
}

function normalizeEngine(raw?: string | null): UpdaterEngine {
  return raw === "tauri" ? "tauri" : "custom";
}

export function normalizeUpdateCheckResult(
  raw: RawUpdateCheckResponse,
  fallbackCurrent: string,
): UpdateCheckResult {
  const pkg = raw.package
    ? {
        kind: raw.package.kind ?? raw.package.installer ?? "",
        url: raw.package.url,
        size: Number(raw.package.size ?? 0),
        sha256: raw.package.sha256,
        ...(raw.package.installer ? { installer: raw.package.installer } : {}),
      }
    : null;
  return {
    has_update: Boolean(raw.has_update),
    current: (raw.current_version ?? raw.current ?? fallbackCurrent).trim(),
    latest: (raw.latest_version ?? raw.latest ?? "").trim(),
    mandatory: Boolean(raw.mandatory),
    notes: typeof raw.notes === "string" ? raw.notes : "",
    page: typeof raw.page === "string" && raw.page.trim() ? raw.page.trim() : DOWNLOAD_PAGE_FALLBACK,
    package: pkg,
    engine: normalizeEngine(raw.engine),
    fallbackReason:
      typeof raw.fallback_reason === "string" && raw.fallback_reason.trim()
        ? raw.fallback_reason.trim()
        : null,
    portable: Boolean(raw.portable),
    error: typeof raw.error === "string" && raw.error.trim() ? raw.error : null,
  };
}

export function extractFilenameFromUrl(url: string, fallbackVersion: string): string {
  const withoutQuery = url.split("?")[0]?.split("#")[0] ?? "";
  const segment = withoutQuery.split("/").pop() ?? "";
  const safe = segment.replace(/[^A-Za-z0-9._-]/g, "");
  return safe || `DartBinPi-${fallbackVersion || "update"}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  return `${value.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "";
  return `${formatBytes(bytesPerSec)}/s`;
}

function initialSnapshot(): UpdaterSnapshot {
  return {
    status: "idle",
    info: null,
    engine: null,
    fallbackReason: null,
    modalOpen: false,
    progress: 0,
    downloaded: 0,
    total: 0,
    speed: 0,
    filePath: null,
    error: null,
    manualMessage: null,
    installMessage: null,
    lastCheckedAt: null,
  };
}

export function createAppUpdaterStore(deps: UpdaterRuntimeDeps) {
  let state: UpdaterSnapshot = initialSnapshot();
  const listeners = new Set<() => void>();
  let unlistenProgress: (() => void) | null = null;
  let startupChecked = false;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const setState = (patch: Partial<UpdaterSnapshot>) => {
    state = { ...state, ...patch };
    notify();
  };

  const cleanupProgressListener = () => {
    if (unlistenProgress) {
      try {
        unlistenProgress();
      } catch {
        // Ignore unlisten errors on teardown.
      }
      unlistenProgress = null;
    }
  };

  const getStorage = () => {
    if (deps.storage !== undefined) return deps.storage;
    if (typeof window === "undefined") return null;
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  };

  async function checkUpdate(manual = false): Promise<UpdateCheckResult | null> {
    if (!deps.isDesktop()) {
      if (manual) {
        setState({
          status: "error",
          error: "Automatic updates are only available in the desktop app.",
        });
      }
      return null;
    }

    if (state.status === "checking" || state.status === "downloading" || state.status === "installing") {
      return state.info;
    }

    setState({
      status: "checking",
      error: null,
      manualMessage: null,
      installMessage: null,
    });

    try {
      const fallbackCurrent = deps.currentVersion();
      const raw = await deps.invoke<RawUpdateCheckResponse>("check_update", {
        currentVersion: fallbackCurrent,
      });
      const result = normalizeUpdateCheckResult(raw, fallbackCurrent);

      const storage = getStorage();
      const pendingVersion = storage?.getItem(PENDING_UPDATE_STORAGE_KEY) ?? null;

      if (result.error) {
        setState({
          status: manual ? "error" : "idle",
          info: result,
          engine: result.engine,
          fallbackReason: result.fallbackReason,
          error: manual ? result.error : null,
          modalOpen: false,
          lastCheckedAt: Date.now(),
        });
        return result;
      }

      if (pendingVersion && pendingVersion === result.current) {
        storage?.removeItem(PENDING_UPDATE_STORAGE_KEY);
      }

      if (result.has_update) {
        if (pendingVersion && pendingVersion === result.latest) {
          storage?.removeItem(PENDING_UPDATE_STORAGE_KEY);
          setState({
            status: "error",
            info: result,
            engine: result.engine,
            fallbackReason: result.fallbackReason,
            modalOpen: true,
            error: `Previous installation of v${result.latest} did not complete. Please download it manually from the website.`,
            lastCheckedAt: Date.now(),
          });
          return result;
        }

        setState({
          status: "available",
          info: result,
          engine: result.engine,
          fallbackReason: result.fallbackReason,
          modalOpen: true,
          filePath: null,
          progress: 0,
          downloaded: 0,
          total: result.package?.size ?? 0,
          speed: 0,
          error: null,
          manualMessage: null,
          installMessage: null,
          lastCheckedAt: Date.now(),
        });
        return result;
      }

      setState({
        status: "up-to-date",
        info: result,
        engine: result.engine,
        fallbackReason: result.fallbackReason,
        modalOpen: false,
        error: null,
        lastCheckedAt: Date.now(),
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setState({
        status: manual ? "error" : "idle",
        error: manual ? message : null,
        modalOpen: false,
        lastCheckedAt: Date.now(),
      });
      return null;
    }
  }

  async function startDownload(): Promise<void> {
    const info = state.info;
    const pkg = info?.package ?? null;
    const usingTauriNative = state.engine === "tauri";
    if (!info || (!pkg && !usingTauriNative)) {
      setState({
        status: "error",
        error: "No installer package is available for this platform.",
      });
      return;
    }
    if (state.status === "downloading" || state.status === "installing") return;

    cleanupProgressListener();
    let lastBytes = 0;
    let lastTs = 0;
    setState({
      status: "downloading",
      modalOpen: true,
      progress: 0,
      downloaded: 0,
      total: pkg?.size || 0,
      speed: 0,
      filePath: null,
      error: null,
      manualMessage: null,
      installMessage: null,
    });

    try {
      unlistenProgress = await deps.listenProgress((payload) => {
        const now = Date.now();
        let speed = typeof payload.speed === "number" && Number.isFinite(payload.speed)
          ? payload.speed
          : state.speed;
        if (payload.speed === undefined) {
          if (payload.downloaded < lastBytes) {
            lastBytes = payload.downloaded;
            lastTs = now;
            speed = 0;
          } else {
            const dt = (now - lastTs) / 1000;
            if (lastTs > 0 && dt > 0.2) {
              speed = Math.max(0, (payload.downloaded - lastBytes) / dt);
            }
            if (lastTs === 0 || dt > 0.2) {
              lastBytes = payload.downloaded;
              lastTs = now;
            }
          }
        }
        const total = payload.total > 0 ? payload.total : state.total;
        const progress = typeof payload.percent === "number" && Number.isFinite(payload.percent)
          ? Math.min(100, Math.max(0, Math.round(payload.percent)))
          : total > 0
            ? Math.min(100, Math.round((payload.downloaded / total) * 100))
            : 0;
        setState({
          downloaded: payload.downloaded,
          total,
          speed,
          progress,
        });
      });

      const filename = pkg?.url
        ? extractFilenameFromUrl(pkg.url, info.latest)
        : `DartBinPi-${info.latest || "update"}`;
      const rawOutcome = await deps.invoke<RawDownloadResponse>("download_update", {
        url: pkg?.url ?? "",
        sha256: pkg?.sha256 ?? "",
        filename,
      });

      const filePath = typeof rawOutcome === "string" ? rawOutcome : rawOutcome.path;
      const nextEngine: UpdaterEngine =
        typeof rawOutcome === "string"
          ? (state.engine ?? "custom")
          : normalizeEngine(rawOutcome.engine);
      const nextFallbackReason =
        typeof rawOutcome === "string"
          ? state.fallbackReason
          : (rawOutcome.fallback_reason?.trim() || state.fallbackReason);

      cleanupProgressListener();
      setState({
        status: "ready",
        engine: nextEngine,
        fallbackReason: nextFallbackReason,
        filePath,
        progress: 100,
        speed: 0,
        error: null,
      });
    } catch (err) {
      cleanupProgressListener();
      const message = err instanceof Error ? err.message : String(err);
      if (message.toLowerCase().includes("cancel") || message.includes("取消")) {
        setState({
          status: "available",
          progress: 0,
          downloaded: 0,
          speed: 0,
          error: null,
        });
      } else {
        setState({
          status: "error",
          speed: 0,
          error: message,
        });
      }
    }
  }

  async function cancelDownload(): Promise<void> {
    if (state.status !== "downloading") return;
    try {
      await deps.invoke<void>("cancel_update_download");
    } catch {
      // Ignore cancel IPC error; download promise will settle.
    }
  }

  async function installUpdate(): Promise<InstallResult | null> {
    if (!state.filePath || state.status === "installing") return null;

    setState({
      status: "installing",
      error: null,
      manualMessage: null,
      installMessage: null,
    });

    const storage = getStorage();
    if (state.info?.latest) {
      try {
        storage?.setItem(PENDING_UPDATE_STORAGE_KEY, state.info.latest);
      } catch {
        // Storage failures should not block install.
      }
    }

    try {
      const result = await deps.invoke<InstallResult>("install_update", {
        path: state.filePath,
        kind: state.info?.package?.kind ?? "",
      });

      if (result.fallback_needed) {
        storage?.removeItem(PENDING_UPDATE_STORAGE_KEY);
        const reason = result.fallback_reason?.trim() || "原生静默安装失败";
        if (state.info?.package?.url) {
          setState({
            status: "available",
            engine: "custom",
            fallbackReason: reason,
            filePath: null,
            progress: 0,
            downloaded: 0,
            speed: 0,
            error: null,
            installMessage: null,
          });
          await startDownload();
        } else {
          setState({
            status: "error",
            engine: "custom",
            fallbackReason: reason,
            filePath: null,
            error: reason,
            installMessage: null,
          });
        }
        return result;
      }

      if (result.manual) {
        storage?.removeItem(PENDING_UPDATE_STORAGE_KEY);
        setState({
          status: "manual",
          engine: result.engine ? normalizeEngine(result.engine) : state.engine,
          manualMessage: result.message ?? null,
          installMessage: null,
          modalOpen: true,
        });
      } else if (result.message) {
        setState({
          installMessage: result.message,
        });
      }
      return result;
    } catch (err) {
      storage?.removeItem(PENDING_UPDATE_STORAGE_KEY);
      const message = err instanceof Error ? err.message : String(err);
      setState({
        status: "error",
        error: message,
        installMessage: null,
      });
      return null;
    }
  }

  function dismissModal(): void {
    if (state.info?.mandatory) return;
    if (state.status === "downloading" || state.status === "installing") return;
    setState({ modalOpen: false });
  }

  function openModal(): void {
    if (!state.info?.has_update) return;
    setState({ modalOpen: true });
  }

  function runStartupCheckOnce(): void {
    if (startupChecked || state.lastCheckedAt !== null || !deps.isDesktop()) return;
    startupChecked = true;
    void checkUpdate(false);
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    checkUpdate,
    startDownload,
    cancelDownload,
    installUpdate,
    dismissModal,
    openModal,
    runStartupCheckOnce,
  };
}
