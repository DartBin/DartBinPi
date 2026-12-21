import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);

const {
  extractLatestTurnError,
  formatTaskOutcomeNotification,
  isAppWindowBackgrounded,
} = await jiti.import("./task-notifications.ts");

const {
  COMPRESS_MAX_DIMENSION,
  COMPRESS_THRESHOLD_BYTES,
  computeScaledDimensions,
  formatCompressionBadgeText,
  hasMeaningfulTransparency,
  shouldBypassImageCompression,
} = await jiti.import("./image-compress.ts");

const {
  isGlobalSessionSearchShortcut,
  OPEN_GLOBAL_SESSION_SEARCH_EVENT,
} = await jiti.import("./session-search-shortcut.ts");

test("task-notifications: isAppWindowBackgrounded detects native blur/hide or document unfocused state", () => {
  const focusedVisibleDoc = { visibilityState: "visible", hasFocus: () => true };
  const blurredVisibleDoc = { visibilityState: "visible", hasFocus: () => false };
  const hiddenDoc = { visibilityState: "hidden", hasFocus: () => true };

  assert.equal(isAppWindowBackgrounded(focusedVisibleDoc, true), false);
  assert.equal(isAppWindowBackgrounded(focusedVisibleDoc, false), true, "native Tauri blur/hide triggers background notification");
  assert.equal(isAppWindowBackgrounded(blurredVisibleDoc, true), true);
  assert.equal(isAppWindowBackgrounded(hiddenDoc, true), true);
});

test("task-notifications: extractLatestTurnError distinguishes clean completion from assistant runtime error", () => {
  assert.equal(extractLatestTurnError([]), null);
  assert.equal(
    extractLatestTurnError([
      { role: "user", content: [{ type: "text", text: "build" }] },
      { role: "assistant", stopReason: "end_turn", content: [{ type: "text", text: "done" }] },
    ]),
    null,
  );
  assert.equal(
    extractLatestTurnError([
      { role: "user", content: [{ type: "text", text: "deploy" }] },
      { role: "assistant", stopReason: "error", errorMessage: "  429   Rate limit exceeded  " },
    ]),
    "429 Rate limit exceeded",
  );
  assert.equal(
    extractLatestTurnError([
      { role: "assistant", stopReason: "error", errorMessage: "old error" },
      { role: "user", content: [{ type: "text", text: "retry" }] },
      { role: "assistant", stopReason: "end_turn" },
    ]),
    null,
  );
});

test("task-notifications: formatTaskOutcomeNotification formats error and background project completions", () => {
  const session = {
    id: "s1",
    name: "重构模型刷新",
    cwd: "/Volumes/N3500/dartbinagent",
    projectRoot: "/Volumes/N3500/dartbinagent",
  };

  const errNotice = formatTaskOutcomeNotification({
    locale: "zh-CN",
    session,
    fallbackTitle: "会话完成",
    fallbackBody: "任务已完成",
    errorDetail: "401 Unauthorized",
  });
  assert.equal(errNotice.title, "重构模型刷新 · 执行出错");
  assert.match(errNotice.body, /401 Unauthorized/);

  const bgNotice = formatTaskOutcomeNotification({
    locale: "zh-CN",
    session,
    fallbackTitle: "会话完成",
    fallbackBody: "任务已完成",
    errorDetail: null,
    isBackgroundSession: true,
  });
  assert.equal(bgNotice.title, "重构模型刷新");
  assert.equal(bgNotice.body, "[dartbinagent] 后台会话已完成");
});

test("image-compress: bypasses GIF/SVG and small images while scaling Retina screenshots to 1400px", () => {
  assert.equal(shouldBypassImageCompression("image/gif", 3 * 1024 * 1024, 2400, 1600), true);
  assert.equal(shouldBypassImageCompression("image/svg+xml", 900 * 1024, 2000, 2000), true);
  assert.equal(shouldBypassImageCompression("image/png", 240 * 1024, 1200, 800), true);
  assert.equal(shouldBypassImageCompression("image/png", COMPRESS_THRESHOLD_BYTES + 1024, 1200, 800), false);
  assert.equal(shouldBypassImageCompression("image/png", 180 * 1024, 2880, 1800), false);

  const scaled = computeScaledDimensions(2880, 1800, COMPRESS_MAX_DIMENSION);
  assert.deepEqual(scaled, { width: 1400, height: 875, scaled: true });

  const unscaled = computeScaledDimensions(1024, 768, COMPRESS_MAX_DIMENSION);
  assert.deepEqual(unscaled, { width: 1024, height: 768, scaled: false });
});

test("image-compress: detects opaque vs transparent RGBA buffers and formats localized summary pill", () => {
  const opaque = new Uint8ClampedArray(16 * 16 * 4).fill(255);
  assert.equal(hasMeaningfulTransparency(opaque, 16, 16), false);

  const transparent = new Uint8ClampedArray(16 * 16 * 4).fill(255);
  transparent[3] = 0; // first pixel alpha = 0
  assert.equal(hasMeaningfulTransparency(transparent, 16, 16), true);

  assert.equal(
    formatCompressionBadgeText(
      { compressedCount: 1, originalTotalBytes: Math.round(3.4 * 1024 * 1024), compressedTotalBytes: 248 * 1024 },
      "zh-CN",
    ),
    "已自动压缩 3.4 MB → 248 KB",
  );
  assert.equal(
    formatCompressionBadgeText(
      { compressedCount: 0, originalTotalBytes: 1000, compressedTotalBytes: 1000 },
      "zh-CN",
    ),
    null,
  );
});

test("session-search-shortcut: matches Cmd+Shift+F and Ctrl+Shift+F while excluding AltGr/IME", () => {
  assert.equal(OPEN_GLOBAL_SESSION_SEARCH_EVENT, "dartbin:open-global-search");
  assert.equal(
    isGlobalSessionSearchShortcut({ key: "F", code: "KeyF", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false }),
    true,
  );
  assert.equal(
    isGlobalSessionSearchShortcut({ key: "f", code: "KeyF", metaKey: false, ctrlKey: true, shiftKey: true, altKey: false }),
    true,
  );
  assert.equal(
    isGlobalSessionSearchShortcut({ key: "f", code: "KeyF", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }),
    false,
  );
  assert.equal(
    isGlobalSessionSearchShortcut({ key: "F", code: "KeyF", metaKey: false, ctrlKey: true, shiftKey: true, altKey: true }),
    false,
  );
  assert.equal(
    isGlobalSessionSearchShortcut({ key: "F", code: "KeyF", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false, isComposing: true }),
    false,
  );
});
