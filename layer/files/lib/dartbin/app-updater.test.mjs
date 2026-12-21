import assert from "node:assert/strict";
import test from "node:test";
import {
  createAppUpdaterStore,
  extractFilenameFromUrl,
  formatBytes,
  normalizeUpdateCheckResult,
  PENDING_UPDATE_STORAGE_KEY,
} from "./app-updater.ts";

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

test("extractFilenameFromUrl strips query string and unsafe chars", () => {
  assert.equal(
    extractFilenameFromUrl("https://dartbin.online/dartbin-pi/download/macos-arm64.dmg?v=0.2.0", "0.2.0"),
    "macos-arm64.dmg",
  );
  assert.equal(extractFilenameFromUrl("https://example.com/", "0.2.0"), "DartBinPi-0.2.0");
  assert.equal(formatBytes(1536), "1.5 KB");
});

test("normalizeUpdateCheckResult maps exact Rust UpdateInfo wire fields", () => {
  const normalized = normalizeUpdateCheckResult(
    {
      has_update: true,
      mandatory: false,
      current_version: "0.1.0",
      latest_version: "0.1.1",
      notes: "Release notes",
      page: "https://dartbin.online/dartbin-pi/download/",
      package: {
        kind: "dmg",
        url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg",
        size: 54251984,
        sha256: "deadbeef",
      },
    },
    "0.1.0",
  );
  assert.equal(normalized.current, "0.1.0");
  assert.equal(normalized.latest, "0.1.1");
  assert.equal(normalized.package?.kind, "dmg");
  assert.equal(normalized.error, null);
});

test("checkUpdate opens modal on Rust UpdateInfo and matches download_update / install_update IPC args", async () => {
  const storage = makeMemoryStorage();
  let progressCb = null;
  let unlistenCount = 0;

  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.0",
    storage,
    listenProgress: async (cb) => {
      progressCb = cb;
      return () => {
        unlistenCount += 1;
      };
    },
    invoke: async (cmd, args) => {
      if (cmd === "check_update") {
        assert.equal(args.currentVersion, "0.1.0");
        return {
          has_update: true,
          current_version: "0.1.0",
          latest_version: "0.2.0",
          mandatory: false,
          notes: "Bug fixes",
          page: "https://dartbin.online/dartbin-pi/download/",
          package: {
            kind: "nsis",
            url: "https://dartbin.online/dartbin-pi/download/windows-x64-setup.exe",
            size: 1000,
            sha256: "abc123",
          },
        };
      }
      if (cmd === "download_update") {
        // Must match src-tauri/src/upgrade.rs::download_update(url, sha256, filename)
        assert.equal(args.url, "https://dartbin.online/dartbin-pi/download/windows-x64-setup.exe");
        assert.equal(args.filename, "windows-x64-setup.exe");
        assert.equal(args.sha256, "abc123");
        progressCb?.({ downloaded: 500, total: 1000, percent: 50, attempt: 1 });
        assert.equal(store.getSnapshot().progress, 50);
        return "/tmp/windows-x64-setup.exe";
      }
      if (cmd === "install_update") {
        // Must match src-tauri/src/upgrade.rs::install_update(path, kind)
        assert.equal(args.path, "/tmp/windows-x64-setup.exe");
        assert.equal(args.kind, "nsis");
        return { manual: false, message: "ok" };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });

  await store.checkUpdate(false);
  assert.equal(store.getSnapshot().status, "available");
  assert.equal(store.getSnapshot().modalOpen, true);
  assert.equal(store.getSnapshot().info?.current, "0.1.0");
  assert.equal(store.getSnapshot().info?.latest, "0.2.0");

  await store.startDownload();
  assert.equal(store.getSnapshot().status, "ready");
  assert.equal(store.getSnapshot().progress, 100);
  assert.equal(store.getSnapshot().filePath, "/tmp/windows-x64-setup.exe");
  assert.equal(unlistenCount, 1);

  await store.installUpdate();
  assert.equal(storage.getItem(PENDING_UPDATE_STORAGE_KEY), "0.2.0");
});

test("mandatory update blocks dismissModal", async () => {
  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.0",
    storage: makeMemoryStorage(),
    listenProgress: async () => () => {},
    invoke: async () => ({
      has_update: true,
      current_version: "0.1.0",
      latest_version: "0.3.0",
      mandatory: true,
      notes: "Security fix",
      page: "https://dartbin.online/dartbin-pi/download/",
      package: null,
    }),
  });

  await store.checkUpdate(false);
  assert.equal(store.getSnapshot().modalOpen, true);
  store.dismissModal();
  assert.equal(store.getSnapshot().modalOpen, true);
});

test("pending update failure is detected on next check and clears marker", async () => {
  const storage = makeMemoryStorage();
  storage.setItem(PENDING_UPDATE_STORAGE_KEY, "0.2.0");

  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.0",
    storage,
    listenProgress: async () => () => {},
    invoke: async () => ({
      has_update: true,
      current_version: "0.1.0",
      latest_version: "0.2.0",
      mandatory: false,
      notes: null,
      page: "https://dartbin.online/dartbin-pi/download/",
      package: null,
    }),
  });

  await store.checkUpdate(false);
  assert.equal(store.getSnapshot().status, "error");
  assert.equal(store.getSnapshot().modalOpen, true);
  assert.match(store.getSnapshot().error, /0\.2\.0/);
  assert.equal(storage.getItem(PENDING_UPDATE_STORAGE_KEY), null);
});

test("manual install (macOS DMG / portable) transitions to manual state and clears pending key", async () => {
  const storage = makeMemoryStorage();
  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.0",
    storage,
    listenProgress: async () => () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_update") {
        return {
          has_update: true,
          current_version: "0.1.0",
          latest_version: "0.2.0",
          mandatory: false,
          notes: "",
          page: "https://dartbin.online/dartbin-pi/download/",
          package: { kind: "dmg", url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg", size: 500, sha256: "fff" },
        };
      }
      if (cmd === "download_update") return "/tmp/macos-arm64.dmg";
      if (cmd === "install_update") {
        assert.equal(args.path, "/tmp/macos-arm64.dmg");
        assert.equal(args.kind, "dmg");
        return { manual: true, message: "已打开安装包，请将 DartBin Pi 拖入「应用程序」完成覆盖更新" };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });

  await store.checkUpdate(true);
  await store.startDownload();
  await store.installUpdate();
  assert.equal(store.getSnapshot().status, "manual");
  assert.match(store.getSnapshot().manualMessage, /应用程序/);
  assert.equal(storage.getItem(PENDING_UPDATE_STORAGE_KEY), null);
});

test("Chinese and English download cancellation errors return gracefully to available state", async () => {
  for (const cancelMsg of ["已取消下载", "Download cancelled"]) {
    const store = createAppUpdaterStore({
      isDesktop: () => true,
      currentVersion: () => "0.1.0",
      storage: makeMemoryStorage(),
      listenProgress: async () => () => {},
      invoke: async (cmd) => {
        if (cmd === "check_update") {
          return {
            has_update: true,
            current_version: "0.1.0",
            latest_version: "0.2.0",
            mandatory: false,
            notes: "",
            page: "https://dartbin.online/dartbin-pi/download/",
            package: { kind: "dmg", url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg", size: 500, sha256: "fff" },
          };
        }
        if (cmd === "download_update") {
          throw new Error(cancelMsg);
        }
        return undefined;
      },
    });

    await store.checkUpdate(true);
    await store.startDownload();
    assert.equal(store.getSnapshot().status, "available");
    assert.equal(store.getSnapshot().error, null);
  }
});

test("runStartupCheckOnce is skipped when user already triggered a manual check", async () => {
  let checkCalls = 0;
  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.1",
    storage: makeMemoryStorage(),
    listenProgress: async () => () => {},
    invoke: async (cmd) => {
      if (cmd === "check_update") {
        checkCalls += 1;
        return {
          has_update: false,
          current_version: "0.1.1",
          latest_version: "0.1.1",
          mandatory: false,
          notes: null,
          page: "https://dartbin.online/dartbin-pi/download/",
          package: null,
        };
      }
      return undefined;
    },
  });

  await store.checkUpdate(true);
  assert.equal(store.getSnapshot().status, "up-to-date");
  store.runStartupCheckOnce();
  await Promise.resolve();
  assert.equal(checkCalls, 1);
});

test("Tauri native update happy path works even without custom fallback package and shows restart message", async () => {
  const storage = makeMemoryStorage();
  const store = createAppUpdaterStore({
    isDesktop: () => true,
    currentVersion: () => "0.1.1",
    storage,
    listenProgress: async () => () => {},
    invoke: async (cmd, args) => {
      if (cmd === "check_update") {
        return {
          has_update: true,
          current_version: "0.1.1",
          latest_version: "0.1.2",
          mandatory: false,
          notes: "Native update notes",
          page: "https://dartbin.online/dartbin-pi/download/",
          package: null,
          engine: "tauri",
          fallback_reason: null,
          portable: false,
        };
      }
      if (cmd === "download_update") {
        assert.equal(args.url, "");
        return { path: "tauri-native", engine: "tauri", fallback_reason: null };
      }
      if (cmd === "install_update") {
        assert.equal(args.path, "tauri-native");
        return {
          manual: false,
          message: "原生更新安装完成，正在自动重启应用…",
          engine: "tauri",
          fallback_needed: false,
          fallback_reason: null,
        };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    },
  });

  await store.checkUpdate(true);
  assert.equal(store.getSnapshot().engine, "tauri");
  assert.equal(store.getSnapshot().status, "available");

  await store.startDownload();
  assert.equal(store.getSnapshot().status, "ready");
  assert.equal(store.getSnapshot().engine, "tauri");
  assert.equal(store.getSnapshot().filePath, "tauri-native");

  await store.installUpdate();
  assert.equal(store.getSnapshot().status, "installing");
  assert.match(store.getSnapshot().installMessage, /重启/);
});

test("native download and install failures automatically degrade to custom installer", async () => {
  // Case A: Rust degrades mid-download inside download_update
  {
    const store = createAppUpdaterStore({
      isDesktop: () => true,
      currentVersion: () => "0.1.1",
      storage: makeMemoryStorage(),
      listenProgress: async () => () => {},
      invoke: async (cmd) => {
        if (cmd === "check_update") {
          return {
            has_update: true,
            current_version: "0.1.1",
            latest_version: "0.1.2",
            mandatory: false,
            notes: "Notes",
            page: "https://dartbin.online/dartbin-pi/download/",
            package: { kind: "dmg", url: "https://example.com/macos-arm64.dmg", size: 1000, sha256: "abc" },
            engine: "tauri",
            fallback_reason: null,
          };
        }
        if (cmd === "download_update") {
          return { path: "/tmp/macos-arm64.dmg", engine: "custom", fallback_reason: "minisign mismatch" };
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    });

    await store.checkUpdate(true);
    assert.equal(store.getSnapshot().engine, "tauri");
    await store.startDownload();
    assert.equal(store.getSnapshot().status, "ready");
    assert.equal(store.getSnapshot().engine, "custom");
    assert.equal(store.getSnapshot().fallbackReason, "minisign mismatch");
    assert.equal(store.getSnapshot().filePath, "/tmp/macos-arm64.dmg");
  }

  // Case B: Native install returns fallback_needed=true -> store automatically re-downloads custom package
  {
    let downloadCalls = 0;
    const store = createAppUpdaterStore({
      isDesktop: () => true,
      currentVersion: () => "0.1.1",
      storage: makeMemoryStorage(),
      listenProgress: async () => () => {},
      invoke: async (cmd, args) => {
        if (cmd === "check_update") {
          return {
            has_update: true,
            current_version: "0.1.1",
            latest_version: "0.1.2",
            mandatory: false,
            notes: "Notes",
            page: "https://dartbin.online/dartbin-pi/download/",
            package: { kind: "dmg", url: "https://example.com/macos-arm64.dmg", size: 1000, sha256: "abc" },
            engine: "tauri",
            fallback_reason: null,
          };
        }
        if (cmd === "download_update") {
          downloadCalls += 1;
          if (downloadCalls === 1) {
            return { path: "tauri-native", engine: "tauri", fallback_reason: null };
          }
          return { path: "/tmp/macos-arm64.dmg", engine: "custom", fallback_reason: null };
        }
        if (cmd === "install_update") {
          if (args.path === "tauri-native") {
            return {
              manual: false,
              message: null,
              engine: "tauri",
              fallback_needed: true,
              fallback_reason: "Permission denied on /Applications",
            };
          }
          return {
            manual: true,
            message: "已打开安装包",
            engine: "custom",
            fallback_needed: false,
            fallback_reason: null,
          };
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    });

    await store.checkUpdate(true);
    await store.startDownload();
    assert.equal(store.getSnapshot().filePath, "tauri-native");

    // Native install triggers automatic fallback download!
    await store.installUpdate();
    assert.equal(downloadCalls, 2);
    assert.equal(store.getSnapshot().engine, "custom");
    assert.equal(store.getSnapshot().status, "ready");
    assert.equal(store.getSnapshot().filePath, "/tmp/macos-arm64.dmg");
    assert.match(store.getSnapshot().fallbackReason, /Permission denied/);

    // Second install opens the custom verified DMG!
    await store.installUpdate();
    assert.equal(store.getSnapshot().status, "manual");
  }
});
