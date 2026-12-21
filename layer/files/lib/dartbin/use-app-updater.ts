"use client";

import { useSyncExternalStore } from "react";
import { APP_VERSION } from "@/lib/branding";
import { isTauriDesktop } from "@/lib/desktop-updater";
import {
  createAppUpdaterStore,
  type DownloadProgressEvent,
  type UpdaterSnapshot,
} from "./app-updater";

let singletonStore: ReturnType<typeof createAppUpdaterStore> | null = null;

export function getAppUpdaterStore() {
  if (!singletonStore) {
    singletonStore = createAppUpdaterStore({
      isDesktop: () => isTauriDesktop(),
      currentVersion: () => APP_VERSION,
      invoke: async <T>(cmd: string, args?: Record<string, unknown>) => {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<T>(cmd, args);
      },
      listenProgress: async (handler) => {
        const { listen } = await import("@tauri-apps/api/event");
        return listen<DownloadProgressEvent>("update:progress", (event) => {
          handler(event.payload);
        });
      },
    });
  }
  return singletonStore;
}

export function useAppUpdater(): UpdaterSnapshot & {
  checkUpdate: (manual?: boolean) => ReturnType<ReturnType<typeof createAppUpdaterStore>["checkUpdate"]>;
  startDownload: () => Promise<void>;
  cancelDownload: () => Promise<void>;
  installUpdate: () => ReturnType<ReturnType<typeof createAppUpdaterStore>["installUpdate"]>;
  dismissModal: () => void;
  openModal: () => void;
  runStartupCheckOnce: () => void;
} {
  const store = getAppUpdaterStore();
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
  return {
    ...snapshot,
    checkUpdate: store.checkUpdate,
    startDownload: store.startDownload,
    cancelDownload: store.cancelDownload,
    installUpdate: store.installUpdate,
    dismissModal: store.dismissModal,
    openModal: store.openModal,
    runStartupCheckOnce: store.runStartupCheckOnce,
  };
}
