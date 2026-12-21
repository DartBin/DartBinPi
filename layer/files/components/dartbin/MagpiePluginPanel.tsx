"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { sendAgentCommand } from "@/lib/agent-client";
import { isTauriDesktop, openExternal, selectFilesNative } from "@/lib/desktop-native";
import { shortenPath } from "@/lib/display-path";
import { errorMessage } from "@/lib/errors";
import { readJsonOrThrow } from "@/lib/fetch-json";
import { useI18n } from "@/hooks/useI18n";
import type { Locale } from "@/lib/i18n/types";
import type {
  MagpiePluginStatus,
  MagpieReleaseCheck,
  MagpieTaskSnapshot,
} from "@/lib/dartbin/magpie-plugin";
import { notifyModelsCatalogRefreshed } from "./ModelRefreshControls";
import {
  ConfigButton,
  ConfigDetailActions,
  ConfigDetailGrid,
  ConfigDetailGridRow,
  ConfigDetailHeader,
  ConfigDetailHeaderInfo,
  ConfigDetailStack,
  ConfigDetailTitle,
  ConfigScopeTag,
  ConfigSectionTitle,
  ConfigSidebarGroupLabel,
  ConfigSidebarItem,
  ConfigSidebarText,
  ConfigStatusDot,
  ConfigSwitch,
} from "../SettingsUi";

export const MAGPIE_FEATURED_KEY = "dartbin:magpie";

const MAGPIE_RELEASES_FALLBACK_URL = "https://github.com/yetone/magpie-releases/releases/latest";

type MagpieAction =
  | "check-update"
  | "install"
  | "upgrade"
  | "import-local"
  | "cancel-task"
  | "enable"
  | "disable"
  | "start-gateway"
  | "sync-models"
  | "clean-conflicts";

interface PanelCopy {
  groupHeading: string;
  sidebarTitle: string;
  officialTag: string;
  title: string;
  summary: string;
  installBtn: string;
  installingBtn: string;
  importLocalBtn: string;
  importingBtn: string;
  openDownloadPageBtn: string;
  cancelBtn: string;
  retryBtn: string;
  importPathPlaceholder: string;
  importConfirmBtn: string;
  downloadSlowHint: string;
  adoptBtn: string;
  checkBtn: string;
  checkingBtn: string;
  upgradeBtn: (ver: string) => string;
  upgradingBtn: string;
  startGatewayBtn: string;
  startingGatewayBtn: string;
  syncModelsBtn: string;
  syncingModelsBtn: string;
  openConsoleBtn: string;
  cleanConflictsBtn: (n: number) => string;
  switchEnable: string;
  switchDisable: string;
  rowCapability: string;
  rowStatus: string;
  rowVersion: string;
  rowGateway: string;
  rowModels: string;
  rowWiring: string;
  rowBinary: string;
  rowConflictCheck: string;
  statusActiveOnline: string;
  statusWiredGatewayOff: string;
  statusPaused: string;
  statusBinaryOnly: string;
  statusNotInstalled: string;
  versionNotInstalled: string;
  upToDate: string;
  updateFound: (ver: string) => string;
  gatewayOnlineText: (url: string) => string;
  gatewayOfflineText: (url: string) => string;
  modelsCountText: (configured: number, live: number | null) => string;
  wiringModelsOk: string;
  wiringModelsOff: string;
  wiringAffinityOk: string;
  wiringExtOk: string;
  wiringExtPaused: string;
  noConflictsText: string;
  sampleRoutesHeading: string;
  featuredBannerTitle: string;
  featuredBannerDesc: string;
  featuredManageBtn: string;
}

const COPY: Partial<Record<Locale, PanelCopy>> & { en: PanelCopy } = {
  "zh-CN": {
    groupHeading: "基础插件（官方精选）",
    sidebarTitle: "Magpie 智能路由网关",
    officialTag: "基础插件",
    title: "Magpie 多模型与本地意图路由引擎",
    summary:
      "将本地模型（Qwen / Ollama / LM Studio / vLLM）与云端主力订阅池化在统一本地网关后：本地模型零成本做每轮意图分流（Intent Routing），复杂任务自动切旗舰模型，额度耗尽无感切号兜底。",
    installBtn: "一键安装并接入",
    installingBtn: "安装中…",
    importLocalBtn: "导入本地安装包",
    importingBtn: "导入中…",
    openDownloadPageBtn: "打开官方下载页",
    cancelBtn: "取消",
    retryBtn: "重试安装",
    importPathPlaceholder: "粘贴本地 magpie 可执行文件完整路径…",
    importConfirmBtn: "导入并接入",
    downloadSlowHint: "网络较慢或无代理时会自动尝试 SHA-256 校验镜像，也可浏览器下载官方二进制后直接导入。",
    adoptBtn: "一键启用接入",
    checkBtn: "检测新版本",
    checkingBtn: "检测中…",
    upgradeBtn: (ver) => `升级至 v${ver}`,
    upgradingBtn: "升级中…",
    startGatewayBtn: "启动本地网关",
    startingGatewayBtn: "启动中…",
    syncModelsBtn: "同步模型",
    syncingModelsBtn: "同步中…",
    openConsoleBtn: "打开路由控制台",
    cleanConflictsBtn: (n) => `清理冲突项 (${n})`,
    switchEnable: "启用 Magpie 路由接入",
    switchDisable: "暂停 Magpie 路由接入",
    rowCapability: "核心能力",
    rowStatus: "运行状态",
    rowVersion: "引擎版本",
    rowGateway: "本地网关",
    rowModels: "同步模型池",
    rowWiring: "Pi 接入校验",
    rowBinary: "二进制路径",
    rowConflictCheck: "冲突自检",
    statusActiveOnline: "已接入并在线服务",
    statusWiredGatewayOff: "已配置接入（本地 3425 网关未启动）",
    statusPaused: "已暂停接入（本地账号与配置已保留）",
    statusBinaryOnly: "已检测到本机二进制（尚未写入 Pi 路由）",
    statusNotInstalled: "未安装（按需安装，默认零后台开销）",
    versionNotInstalled: "未安装",
    upToDate: "已是最新官方版本",
    updateFound: (ver) => `发现新版本 v${ver}`,
    gatewayOnlineText: (url) => `在线 · ${url}`,
    gatewayOfflineText: (url) => `未连接 · ${url}`,
    modelsCountText: (cfg, live) =>
      live !== null ? `已接入 ${cfg} 个模型与路由组（网关实时在线 ${live} 个）` : `已配置 ${cfg} 个模型与路由组`,
    wiringModelsOk: "providers.magpie 已就绪",
    wiringModelsOff: "providers.magpie 未启用",
    wiringAffinityOk: "Prompt Cache 会话亲和性已开启",
    wiringExtOk: "原生伴侣扩展 extensions/magpie.ts 已挂载",
    wiringExtPaused: "伴侣扩展已暂停",
    noConflictsText: "无冲突（未混装第三方 npm:pi-magpie，插件路径干净）",
    sampleRoutesHeading: "当前已挂载路由组与模型示例",
    featuredBannerTitle: "Magpie 智能路由网关（推荐基础插件）",
    featuredBannerDesc: "支持本地模型零成本意图分流 + 多订阅号池自动故障转移，直接纳管官方原生引擎，支持版本检测与一键热升级。",
    featuredManageBtn: "查看与管理",
  },
  "zh-TW": {
    groupHeading: "基礎外掛（官方精選）",
    sidebarTitle: "Magpie 智慧路由閘道",
    officialTag: "基礎外掛",
    title: "Magpie 多模型與本機意圖路由引擎",
    summary:
      "將本機模型（Qwen / Ollama / LM Studio / vLLM）與雲端訂閱池化在統一本機閘道後：本機模型零成本做意圖分流，額度耗盡無感自動切號兜底。",
    installBtn: "一鍵安裝並接入",
    installingBtn: "安裝中…",
    importLocalBtn: "匯入本機安裝檔",
    importingBtn: "匯入中…",
    openDownloadPageBtn: "開啟官方下載頁",
    cancelBtn: "取消",
    retryBtn: "重試安裝",
    importPathPlaceholder: "貼上本機 magpie 執行檔完整路徑…",
    importConfirmBtn: "匯入並接入",
    downloadSlowHint: "網路較慢或無代理時會自動嘗試 SHA-256 校驗鏡像，也可瀏覽器下載後直接匯入。",
    adoptBtn: "一鍵啟用接入",
    checkBtn: "檢查新版本",
    checkingBtn: "檢查中…",
    upgradeBtn: (ver) => `升級至 v${ver}`,
    upgradingBtn: "升級中…",
    startGatewayBtn: "啟動本機閘道",
    startingGatewayBtn: "啟動中…",
    syncModelsBtn: "同步模型",
    syncingModelsBtn: "同步中…",
    openConsoleBtn: "開啟路由控制台",
    cleanConflictsBtn: (n) => `清理衝突項 (${n})`,
    switchEnable: "啟用 Magpie 路由接入",
    switchDisable: "暫停 Magpie 路由接入",
    rowCapability: "核心能力",
    rowStatus: "執行狀態",
    rowVersion: "引擎版本",
    rowGateway: "本機閘道",
    rowModels: "同步模型池",
    rowWiring: "Pi 接入校驗",
    rowBinary: "執行檔路徑",
    rowConflictCheck: "衝突自檢",
    statusActiveOnline: "已接入並在線服務",
    statusWiredGatewayOff: "已設定接入（本機 3425 閘道未啟動）",
    statusPaused: "已暫停接入（帳號與設定已保留）",
    statusBinaryOnly: "已偵測到本機執行檔（尚未接入 Pi）",
    statusNotInstalled: "未安裝（按需安裝，零背景開銷）",
    versionNotInstalled: "未安裝",
    upToDate: "已是最新官方版本",
    updateFound: (ver) => `發現新版本 v${ver}`,
    gatewayOnlineText: (url) => `在線 · ${url}`,
    gatewayOfflineText: (url) => `未連線 · ${url}`,
    modelsCountText: (cfg, live) =>
      live !== null ? `已接入 ${cfg} 個模型與路由組（閘道即時在線 ${live} 個）` : `已設定 ${cfg} 個模型與路由組`,
    wiringModelsOk: "providers.magpie 已就緒",
    wiringModelsOff: "providers.magpie 未啟用",
    wiringAffinityOk: "Prompt Cache 工作階段親和性已開啟",
    wiringExtOk: "原生伴侶擴充 extensions/magpie.ts 已掛載",
    wiringExtPaused: "伴侶擴充已暫停",
    noConflictsText: "無衝突（未混裝第三方 npm:pi-magpie，外掛路徑乾淨）",
    sampleRoutesHeading: "目前已掛載路由組與模型範例",
    featuredBannerTitle: "Magpie 智慧路由閘道（推薦基礎外掛）",
    featuredBannerDesc: "支援本機模型零成本意圖分流 + 多訂閱號池自動切換，支援版本檢測與一鍵升級。",
    featuredManageBtn: "檢視與管理",
  },
  en: {
    groupHeading: "Official Basics",
    sidebarTitle: "Magpie Smart Router",
    officialTag: "Core Add-on",
    title: "Magpie Multi-Model & Local Intent Router",
    summary:
      "Pools local models (Qwen / Ollama / LM Studio / vLLM) and cloud plans behind one local gateway: zero-cost local intent routing per turn, automatic quota failover, and native session cache affinity.",
    installBtn: "Install & Connect",
    installingBtn: "Installing…",
    importLocalBtn: "Import Local Binary",
    importingBtn: "Importing…",
    openDownloadPageBtn: "Open Official Downloads",
    cancelBtn: "Cancel",
    retryBtn: "Retry Install",
    importPathPlaceholder: "Paste full path to local magpie binary…",
    importConfirmBtn: "Import & Connect",
    downloadSlowHint: "Automatically falls back to SHA-256-verified mirrors if direct GitHub download stalls, or import a browser-downloaded binary.",
    adoptBtn: "Enable Wiring",
    checkBtn: "Check Updates",
    checkingBtn: "Checking…",
    upgradeBtn: (ver) => `Upgrade to v${ver}`,
    upgradingBtn: "Upgrading…",
    startGatewayBtn: "Start Gateway",
    startingGatewayBtn: "Starting…",
    syncModelsBtn: "Sync Models",
    syncingModelsBtn: "Syncing…",
    openConsoleBtn: "Open Console",
    cleanConflictsBtn: (n) => `Clean Conflicts (${n})`,
    switchEnable: "Enable Magpie integration",
    switchDisable: "Pause Magpie integration",
    rowCapability: "Capabilities",
    rowStatus: "Status",
    rowVersion: "Engine Version",
    rowGateway: "Local Gateway",
    rowModels: "Model Pool",
    rowWiring: "Pi Wiring",
    rowBinary: "Binary Path",
    rowConflictCheck: "Conflict Check",
    statusActiveOnline: "Connected & serving live",
    statusWiredGatewayOff: "Wired in Pi (local :3425 gateway offline)",
    statusPaused: "Paused (accounts & routing config preserved)",
    statusBinaryOnly: "Binary detected (not wired to Pi yet)",
    statusNotInstalled: "Not installed (opt-in, zero overhead until installed)",
    versionNotInstalled: "Not installed",
    upToDate: "Up to date",
    updateFound: (ver) => `Update available: v${ver}`,
    gatewayOnlineText: (url) => `Online · ${url}`,
    gatewayOfflineText: (url) => `Offline · ${url}`,
    modelsCountText: (cfg, live) =>
      live !== null ? `${cfg} models & routing groups (${live} live on gateway)` : `${cfg} configured models & routing groups`,
    wiringModelsOk: "providers.magpie active",
    wiringModelsOff: "providers.magpie inactive",
    wiringAffinityOk: "Prompt cache session affinity enabled",
    wiringExtOk: "Native extension extensions/magpie.ts loaded",
    wiringExtPaused: "Companion extension paused",
    noConflictsText: "Clean (no conflicting npm:pi-magpie or broken package paths)",
    sampleRoutesHeading: "Active routing groups & sample models",
    featuredBannerTitle: "Magpie Smart Router (Recommended Basic Plugin)",
    featuredBannerDesc: "Local intent routing + multi-account quota failover, managed natively with 1-click version check & upgrade.",
    featuredManageBtn: "Manage",
  },
};

function formatTransferBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface MagpiePluginController {
  status: MagpiePluginStatus | null;
  release: MagpieReleaseCheck | null;
  task: MagpieTaskSnapshot | null;
  loading: boolean;
  busyAction: MagpieAction | null;
  message: string | null;
  error: string | null;
  reloadStatus: () => Promise<void>;
  runAction: (action: MagpieAction, payload?: { sourcePath?: string; expectedSha256?: string }) => Promise<void>;
}

export function useMagpiePluginController({
  cwd,
  sessionId,
  onPluginsChanged,
  onReloaded,
}: {
  cwd: string;
  sessionId: string | null;
  onPluginsChanged?: () => Promise<void> | void;
  onReloaded?: () => void;
}): MagpiePluginController {
  const [status, setStatus] = useState<MagpiePluginStatus | null>(null);
  const [release, setRelease] = useState<MagpieReleaseCheck | null>(null);
  const [task, setTask] = useState<MagpieTaskSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<MagpieAction | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const autoCleanedRef = useRef(false);
  const autoCheckedVerRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);
  const lastHandledTaskIdRef = useRef<string | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshFullAfterTask = useCallback(async () => {
    try {
      const res = await fetch(`/api/plugins/magpie?cwd=${encodeURIComponent(cwd)}`, {
        cache: "no-store",
      });
      const data = await readJsonOrThrow<{ status: MagpiePluginStatus; task?: MagpieTaskSnapshot }>(res);
      if (unmountedRef.current) return;
      setStatus(data.status);
      if (data.task) setTask(data.task);
      notifyModelsCatalogRefreshed();
      await onPluginsChanged?.();
      if (sessionId) {
        try {
          await sendAgentCommand(sessionId, { type: "reload" });
          onReloaded?.();
        } catch {
          // Best-effort session reload.
        }
      }
    } catch (err) {
      if (!unmountedRef.current) setError(errorMessage(err));
    }
  }, [cwd, onPluginsChanged, onReloaded, sessionId]);

  const startPolling = useCallback(() => {
    stopPolling();
    const tick = async () => {
      if (unmountedRef.current) return;
      try {
        const res = await fetch("/api/plugins/magpie?taskOnly=1", { cache: "no-store" });
        const data = await readJsonOrThrow<{ task: MagpieTaskSnapshot }>(res);
        if (unmountedRef.current) return;
        const nextTask = data.task;
        setTask(nextTask);
        if (nextTask.running) {
          pollTimerRef.current = setTimeout(() => void tick(), 600);
          return;
        }
        setBusyAction(null);
        if (nextTask.id && lastHandledTaskIdRef.current !== nextTask.id) {
          lastHandledTaskIdRef.current = nextTask.id;
          if (nextTask.stage === "completed") {
            setError(null);
            if (nextTask.message) setMessage(nextTask.message);
            await refreshFullAfterTask();
          } else if (nextTask.stage === "failed") {
            setMessage(null);
            setError(nextTask.error || "安装失败");
          } else if (nextTask.stage === "cancelled") {
            setError(null);
            setMessage(nextTask.message || "已取消安装任务");
          }
        }
      } catch {
        if (!unmountedRef.current) {
          pollTimerRef.current = setTimeout(() => void tick(), 1200);
        }
      }
    };
    pollTimerRef.current = setTimeout(() => void tick(), 500);
  }, [refreshFullAfterTask, stopPolling]);

  const runAction = useCallback(
    async (action: MagpieAction, payload?: { sourcePath?: string; expectedSha256?: string }) => {
      setBusyAction(action);
      if (action !== "check-update" && action !== "cancel-task") {
        setMessage(null);
      }
      if (action !== "cancel-task") {
        setError(null);
      }
      try {
        const res = await fetch("/api/plugins/magpie", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, cwd, ...(payload ?? {}) }),
        });
        const data = await readJsonOrThrow<{
          status?: MagpiePluginStatus;
          release?: MagpieReleaseCheck;
          task?: MagpieTaskSnapshot;
          message?: string;
        }>(res);
        if (unmountedRef.current) return;
        if (data.status) setStatus(data.status);
        if (data.release) setRelease(data.release);
        if (data.task) setTask(data.task);
        if (data.message) setMessage(data.message);

        if ((action === "install" || action === "upgrade") && data.task?.running) {
          startPolling();
          return;
        }
        if (action === "cancel-task") {
          stopPolling();
          setBusyAction(null);
          return;
        }

        if (action !== "check-update") {
          notifyModelsCatalogRefreshed();
          await onPluginsChanged?.();
          if (sessionId && (action === "import-local" || action === "enable" || action === "disable")) {
            try {
              await sendAgentCommand(sessionId, { type: "reload" });
              onReloaded?.();
            } catch {
              // Session reload is best-effort if session is currently streaming.
            }
          }
        }
        setBusyAction(null);
      } catch (err) {
        if (!unmountedRef.current) {
          setError(errorMessage(err));
          setBusyAction(null);
        }
      }
    },
    [cwd, onPluginsChanged, onReloaded, sessionId, startPolling, stopPolling],
  );

  const reloadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/plugins/magpie?cwd=${encodeURIComponent(cwd)}`, {
        cache: "no-store",
      });
      const data = await readJsonOrThrow<{ status: MagpiePluginStatus; task?: MagpieTaskSnapshot }>(res);
      if (unmountedRef.current) return;
      setStatus(data.status);
      if (data.task) {
        setTask(data.task);
        if (data.task.running) {
          setBusyAction(data.task.action ?? "install");
          startPolling();
          return;
        }
        if (data.task.stage === "failed" && data.task.error && !data.status.binaryInstalled) {
          setError(data.task.error);
        }
      }

      // Automatically clean conflicting third-party packages or broken legacy relative paths once.
      if (!autoCleanedRef.current && data.status.conflicts.length > 0) {
        autoCleanedRef.current = true;
        void runAction("clean-conflicts");
        return;
      }

      // Automatically check latest release version once per installed binary version.
      if (
        data.status.binaryInstalled &&
        data.status.installedVersion &&
        autoCheckedVerRef.current !== data.status.installedVersion
      ) {
        autoCheckedVerRef.current = data.status.installedVersion;
        void runAction("check-update");
      }
    } catch (err) {
      if (!unmountedRef.current) setError(errorMessage(err));
    } finally {
      if (!unmountedRef.current) setLoading(false);
    }
  }, [cwd, runAction, startPolling]);

  useEffect(() => {
    unmountedRef.current = false;
    void reloadStatus();
    return () => {
      unmountedRef.current = true;
      stopPolling();
    };
  }, [reloadStatus, stopPolling]);

  return {
    status,
    release,
    task,
    loading,
    busyAction,
    message,
    error,
    reloadStatus,
    runAction,
  };
}

function resolveDotProps(status: MagpiePluginStatus | null): { active: boolean; color?: string } {
  if (!status) return { active: false };
  if (status.wiredInModels && status.gatewayOnline) {
    return { active: true, color: "var(--accent)" };
  }
  if (status.wiredInModels || status.binaryInstalled) {
    return { active: !status.paused, color: status.paused ? "var(--text-dim)" : "var(--warning)" };
  }
  return { active: false, color: "var(--text-dim)" };
}

export function MagpieSidebarGroup({
  controller,
  selected,
  onSelect,
}: {
  controller: MagpiePluginController;
  selected: boolean;
  onSelect: () => void;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const { status, release } = controller;
  const dot = resolveDotProps(status);

  return (
    <div className="config-sidebar-group">
      <ConfigSidebarGroupLabel>{copy.groupHeading}</ConfigSidebarGroupLabel>
      <ConfigSidebarItem active={selected} title={copy.title} onClick={onSelect}>
        <ConfigStatusDot active={dot.active} color={dot.color} />
        <ConfigSidebarText className={`is-grow${status?.paused ? " is-muted" : ""}`}>
          {copy.sidebarTitle}
        </ConfigSidebarText>
        {status?.installedVersion && (
          <span className="db-magpie-ver-chip">v{status.installedVersion}</span>
        )}
        {release?.updateAvailable && (
          <span title={copy.updateFound(release.latestVersion ?? "")} className="skill-update-indicator">
            ↑
          </span>
        )}
      </ConfigSidebarItem>
    </div>
  );
}

export function MagpieFeaturedCard({
  controller,
  onOpenDetail,
}: {
  controller: MagpiePluginController;
  onOpenDetail: () => void;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const { status, release } = controller;

  return (
    <div className="db-magpie-featured-banner">
      <div className="db-magpie-featured-info">
        <div className="db-magpie-featured-top">
          <span className="db-magpie-featured-title">{copy.featuredBannerTitle}</span>
          {status?.installedVersion && (
            <span className="db-magpie-ver-chip">v{status.installedVersion}</span>
          )}
          {release?.updateAvailable && release.latestVersion && (
            <span className="db-magpie-update-pill">{copy.updateFound(release.latestVersion)}</span>
          )}
        </div>
        <div className="db-magpie-featured-desc">{copy.featuredBannerDesc}</div>
      </div>
      <ConfigButton size="small" variant="secondary" onClick={onOpenDetail}>
        {copy.featuredManageBtn}
      </ConfigButton>
    </div>
  );
}

export function MagpiePluginDetail({
  controller,
}: {
  controller: MagpiePluginController;
}) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;
  const { status, release, task, loading, busyAction, message, error, runAction } = controller;
  const [webImportOpen, setWebImportOpen] = useState(false);
  const [webImportPath, setWebImportPath] = useState("");

  if (loading && !status) {
    return (
      <ConfigDetailStack>
        <div style={{ fontSize: 13, color: "var(--text-muted)", padding: "12px 0" }}>
          正在读取本机 Magpie 引擎与路由网关状态…
        </div>
      </ConfigDetailStack>
    );
  }

  const isInstalledOrWired = Boolean(status?.binaryInstalled || status?.wiredInModels || status?.paused);
  const isEnabled = Boolean(status?.wiredInModels);
  const updateAvailable = Boolean(release?.updateAvailable && release.latestVersion);
  const taskRunning = Boolean(task?.running);
  const busy = busyAction !== null || taskRunning;
  const downloadPercent =
    task && task.totalBytes > 0
      ? Math.min(100, Math.round((task.downloadedBytes / task.totalBytes) * 100))
      : null;

  const handleImportLocalClick = async () => {
    if (isTauriDesktop()) {
      const isWin = typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent);
      try {
        const picked = await selectFilesNative({
          multiple: false,
          title: copy.importLocalBtn,
          filters: isWin ? [{ name: "Magpie CLI Executable", extensions: ["exe"] }] : undefined,
        });
        if (picked[0]) {
          await runAction("import-local", { sourcePath: picked[0] });
        }
      } catch {
        setWebImportOpen(true);
      }
      return;
    }
    setWebImportOpen((open) => !open);
  };

  const downloadPageUrl = release?.releaseUrl || MAGPIE_RELEASES_FALLBACK_URL;

  const statusText = !status
    ? copy.statusNotInstalled
    : status.wiredInModels && status.gatewayOnline
    ? copy.statusActiveOnline
    : status.wiredInModels
    ? copy.statusWiredGatewayOff
    : status.paused
    ? copy.statusPaused
    : status.binaryInstalled
    ? copy.statusBinaryOnly
    : copy.statusNotInstalled;

  const statusToneColor =
    status?.wiredInModels && status?.gatewayOnline
      ? "var(--accent)"
      : status?.wiredInModels
      ? "var(--warning)"
      : "var(--text-muted)";

  return (
    <ConfigDetailStack>
      <div className="config-detail-heading">
        <ConfigDetailHeader className="is-top-aligned">
          <ConfigDetailHeaderInfo>
            <ConfigScopeTag scope="global">{copy.officialTag}</ConfigScopeTag>
            <ConfigDetailTitle>{copy.title}</ConfigDetailTitle>
          </ConfigDetailHeaderInfo>

          <ConfigDetailActions>
            {!isInstalledOrWired ? (
              <>
                <ConfigButton
                  size="small"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void runAction("install")}
                >
                  {busyAction === "install" || (taskRunning && task?.action === "install")
                    ? copy.installingBtn
                    : copy.installBtn}
                </ConfigButton>
                <ConfigButton
                  size="small"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void handleImportLocalClick()}
                >
                  {busyAction === "import-local" ? copy.importingBtn : copy.importLocalBtn}
                </ConfigButton>
              </>
            ) : (
              <>
                {!status?.wiredInModels && !status?.paused && status?.binaryInstalled && (
                  <ConfigButton
                    size="small"
                    variant="primary"
                    disabled={busy}
                    onClick={() => void runAction("install")}
                  >
                    {busyAction === "install" ? copy.installingBtn : copy.adoptBtn}
                  </ConfigButton>
                )}

                {status?.binaryInstalled && (
                  <ConfigButton
                    size="small"
                    variant={updateAvailable ? "primary" : undefined}
                    disabled={busy}
                    onClick={() => void runAction(updateAvailable ? "upgrade" : "check-update")}
                  >
                    {busyAction === "upgrade"
                      ? copy.upgradingBtn
                      : busyAction === "check-update"
                      ? copy.checkingBtn
                      : updateAvailable && release?.latestVersion
                      ? copy.upgradeBtn(release.latestVersion)
                      : copy.checkBtn}
                  </ConfigButton>
                )}

                {status?.binaryInstalled && !status.gatewayOnline && (
                  <ConfigButton
                    size="small"
                    disabled={busy}
                    onClick={() => void runAction("start-gateway")}
                  >
                    {busyAction === "start-gateway" ? copy.startingGatewayBtn : copy.startGatewayBtn}
                  </ConfigButton>
                )}

                {status?.wiredInModels && (
                  <ConfigButton
                    size="small"
                    disabled={busy}
                    onClick={() => void runAction("sync-models")}
                  >
                    {busyAction === "sync-models" ? copy.syncingModelsBtn : copy.syncModelsBtn}
                  </ConfigButton>
                )}

                {status?.gatewayOnline && (
                  <ConfigButton
                    size="small"
                    disabled={busy}
                    onClick={() => void openExternal(status.gatewayWebUrl)}
                  >
                    {copy.openConsoleBtn}
                  </ConfigButton>
                )}

                <ConfigSwitch
                  checked={isEnabled}
                  loading={busyAction === "enable" || busyAction === "disable"}
                  onChange={() => void runAction(isEnabled ? "disable" : "enable")}
                  label={isEnabled ? copy.switchDisable : copy.switchEnable}
                />
              </>
            )}
          </ConfigDetailActions>
        </ConfigDetailHeader>
      </div>

      <ConfigDetailGrid>
        <ConfigDetailGridRow label={copy.rowCapability}>
          {copy.summary}
        </ConfigDetailGridRow>

        <ConfigDetailGridRow label={copy.rowStatus} tone="plain" style={{ color: statusToneColor, fontWeight: 500 }}>
          {statusText}
        </ConfigDetailGridRow>

        <ConfigDetailGridRow label={copy.rowVersion} tone="plain">
          <div className="skill-version-row">
            <span className="skill-version-value">
              {status?.installedVersion
                ? `v${status.installedVersion}${status.installMethod !== "unknown" ? ` (${status.installMethod})` : ""}`
                : copy.versionNotInstalled}
            </span>
            {updateAvailable && release?.latestVersion && (
              <span className="skill-version-value is-update">
                {copy.updateFound(release.latestVersion)}
              </span>
            )}
            {!updateAvailable && release?.latestVersion && status?.installedVersion && (
              <span className="skill-update-status is-success">
                {copy.upToDate}
              </span>
            )}
            {release?.error && (
              <span className="skill-update-status is-muted" title={release.error}>
                {release.error}
              </span>
            )}
          </div>
        </ConfigDetailGridRow>

        <ConfigDetailGridRow label={copy.rowGateway} mono>
          <span style={{ color: status?.gatewayOnline ? "var(--success, var(--accent))" : "var(--text-muted)" }}>
            {status?.gatewayOnline
              ? copy.gatewayOnlineText(status.gatewayUrl)
              : copy.gatewayOfflineText(status?.gatewayUrl ?? "http://127.0.0.1:3425/v1")}
          </span>
        </ConfigDetailGridRow>

        <ConfigDetailGridRow label={copy.rowModels}>
          {copy.modelsCountText(status?.configuredModelCount ?? 0, status?.liveModelCount ?? null)}
        </ConfigDetailGridRow>

        <ConfigDetailGridRow label={copy.rowWiring}>
          <div className="db-magpie-check-pills">
            <span className={`db-magpie-pill ${status?.wiredInModels ? "is-ok" : "is-muted"}`}>
              {status?.wiredInModels ? `✓ ${copy.wiringModelsOk}` : copy.wiringModelsOff}
            </span>
            {status?.sessionAffinityEnabled && (
              <span className="db-magpie-pill is-ok">✓ {copy.wiringAffinityOk}</span>
            )}
            {status?.extensionPresent && (
              <span className="db-magpie-pill is-ok">✓ {copy.wiringExtOk}</span>
            )}
            {status?.extensionPaused && (
              <span className="db-magpie-pill is-muted">{copy.wiringExtPaused}</span>
            )}
          </div>
        </ConfigDetailGridRow>

        {status?.binaryPath && (
          <ConfigDetailGridRow label={copy.rowBinary} tone="muted" mono>
            {shortenPath(status.binaryPath)}
          </ConfigDetailGridRow>
        )}

        <ConfigDetailGridRow label={copy.rowConflictCheck}>
          {status && status.conflicts.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {status.conflicts.map((item) => (
                <div key={item.source} style={{ fontSize: 12, color: "var(--warning)" }}>
                  <code>{item.source}</code> — {item.reason}
                </div>
              ))}
              <div>
                <ConfigButton
                  size="small"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void runAction("clean-conflicts")}
                >
                  {copy.cleanConflictsBtn(status.conflicts.length)}
                </ConfigButton>
              </div>
            </div>
          ) : (
            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>✓ {copy.noConflictsText}</span>
          )}
        </ConfigDetailGridRow>
      </ConfigDetailGrid>

      {status && status.sampleModels.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <ConfigSectionTitle>{copy.sampleRoutesHeading}</ConfigSectionTitle>
          <div className="db-magpie-route-chips">
            {status.defaultProvider === "magpie" && status.defaultModel && (
              <span className="db-magpie-route-chip is-default" title="默认路由模型">
                ★ {status.defaultModel}
              </span>
            )}
            {status.sampleModels
              .filter((id) => !(status.defaultProvider === "magpie" && id === status.defaultModel))
              .map((id) => (
                <span key={id} className="db-magpie-route-chip">
                  {id}
                </span>
              ))}
          </div>
        </div>
      )}

      {taskRunning && task && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 8,
            padding: "10px 12px",
            borderRadius: 8,
            border: "1px solid var(--border)",
            background: "var(--surface-hover, rgba(128,128,128,0.06))",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 12, color: "var(--text)" }}>
              {task.message || copy.installingBtn}
              {task.sourceLabel ? ` · ${task.sourceLabel}` : ""}
            </span>
            <ConfigButton size="small" variant="secondary" onClick={() => void runAction("cancel-task")}>
              {copy.cancelBtn}
            </ConfigButton>
          </div>
          <div
            style={{
              height: 6,
              width: "100%",
              borderRadius: 999,
              overflow: "hidden",
              background: "var(--border)",
            }}
          >
            <div
              style={{
                height: "100%",
                width: downloadPercent !== null ? `${downloadPercent}%` : "35%",
                borderRadius: 999,
                background: "var(--accent)",
                transition: "width 200ms ease",
              }}
            />
          </div>
          {task.stage === "downloading" && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", fontVariantNumeric: "tabular-nums" }}>
              {formatTransferBytes(task.downloadedBytes)}
              {task.totalBytes > 0 ? ` / ${formatTransferBytes(task.totalBytes)}` : ""}
              {downloadPercent !== null ? ` · ${downloadPercent}%` : ""}
              {task.bytesPerSec > 0 ? ` · ${formatTransferBytes(task.bytesPerSec)}/s` : ""}
            </div>
          )}
        </div>
      )}

      {webImportOpen && (
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="text"
            value={webImportPath}
            onChange={(e) => setWebImportPath(e.target.value)}
            placeholder={copy.importPathPlaceholder}
            style={{
              flex: 1,
              height: 30,
              padding: "0 10px",
              fontSize: 12,
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "transparent",
              color: "var(--text)",
            }}
          />
          <ConfigButton
            size="small"
            variant="primary"
            disabled={busy || !webImportPath.trim()}
            onClick={() => {
              const target = webImportPath.trim();
              if (!target) return;
              setWebImportOpen(false);
              setWebImportPath("");
              void runAction("import-local", { sourcePath: target });
            }}
          >
            {copy.importConfirmBtn}
          </ConfigButton>
        </div>
      )}

      {!isInstalledOrWired && !taskRunning && (
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
          <span>{copy.downloadSlowHint}</span>
          <ConfigButton size="small" variant="secondary" onClick={() => void openExternal(downloadPageUrl)}>
            {copy.openDownloadPageBtn}
          </ConfigButton>
        </div>
      )}

      {message && (
        <div style={{ fontSize: 12, color: "var(--success, var(--accent))" }}>
          {message}
        </div>
      )}
      {error && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 12, color: "var(--danger)", whiteSpace: "pre-wrap" }}>
            {error}
          </div>
          {!taskRunning && (
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <ConfigButton size="small" variant="primary" disabled={busy} onClick={() => void runAction(isInstalledOrWired ? "upgrade" : "install")}>
                {copy.retryBtn}
              </ConfigButton>
              <ConfigButton size="small" variant="secondary" disabled={busy} onClick={() => void handleImportLocalClick()}>
                {copy.importLocalBtn}
              </ConfigButton>
              <ConfigButton size="small" variant="secondary" onClick={() => void openExternal(downloadPageUrl)}>
                {copy.openDownloadPageBtn}
              </ConfigButton>
            </div>
          )}
        </div>
      )}
    </ConfigDetailStack>
  );
}
