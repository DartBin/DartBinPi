/**
 * Sentinels for the DartBin layer (this fork on top of abcwyc/pi-agent-desktop).
 *
 * The layer is one stylesheet plus one import line. Both can be lost by a
 * clean merge without any test noticing, so they are pinned here. The rules
 * and the merge procedure live in scripts/dartbin-ownership.json.
 */

import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (file) => readFile(join(rootDir, file), "utf8");
const exists = (file) => access(join(rootDir, file)).then(() => true, () => false);

const manifest = JSON.parse(await read("scripts/dartbin-ownership.json"));

test("app/layout.tsx imports the DartBin theme after the native theme", async () => {
  const layout = await read("app/layout.tsx");
  const native = layout.indexOf('"./native-theme.css"');
  const dartbin = layout.indexOf('"./dartbin-theme.css"');
  assert.ok(native >= 0, "app/layout.tsx no longer imports ./native-theme.css");
  assert.ok(dartbin >= 0, "app/layout.tsx lost the ./dartbin-theme.css import");
  assert.ok(
    dartbin > native,
    "app/dartbin-theme.css must be imported after app/native-theme.css, or upstream rules win the cascade",
  );
});

test("the DartBin theme still defines the tokens the layer is built on", async () => {
  const css = await read("app/dartbin-theme.css");
  const required = [
    "--bg",
    "--bg-panel",
    "--surface",
    "--bg-hover",
    "--bg-selected",
    "--border",
    "--separator",
    "--text",
    "--text-muted",
    "--accent",
    "--accent-contrast",
    "--menu-selection-color",
    "--focus-ring",
    "--selection",
    "--radius-sm",
    "--radius-md",
    "--radius-lg",
    "--radius-xl",
    "--shadow-popover",
    "--db-aura",
  ];
  const missing = required.filter((token) => !css.includes(`${token}:`));
  assert.deepEqual(missing, [], "app/dartbin-theme.css lost these tokens");
});

test("the DartBin theme keeps a dark palette", async () => {
  const css = await read("app/dartbin-theme.css");
  assert.match(css, /html\.dark\s*\{/, "app/dartbin-theme.css lost its html.dark block");
});

test("no DartBin rule leaked into a file this fork does not own", async () => {
  for (const file of manifest.upstreamOwnedNeverEdit) {
    const source = await read(file);
    assert.ok(
      !/dartbin|--db-/.test(source),
      `${file} contains DartBin styling. Our rules belong in app/dartbin-theme.css; restore this file from upstream.`,
    );
  }
});

test("every DartBin-owned path exists", async () => {
  const missing = [];
  for (const path of manifest.dartbinOwnedPaths) {
    if (!(await exists(path))) missing.push(path);
  }
  assert.deepEqual(missing, [], "declared in scripts/dartbin-ownership.json but absent");
});

test("every upstream file we touch is declared", async () => {
  const declared = manifest.upstreamFilesWeTouch.map((entry) => entry.path);
  assert.ok(
    declared.includes("app/layout.tsx"),
    "app/layout.tsx is edited by this fork and must stay in upstreamFilesWeTouch",
  );
  const missing = [];
  for (const path of declared) {
    if (!(await exists(path))) missing.push(path);
  }
  assert.deepEqual(missing, [], "declared in upstreamFilesWeTouch but absent");
});

test("the server still refreshes the model list once at startup", async () => {
  const instrumentation = await read("instrumentation-node.ts");
  assert.ok(
    instrumentation.includes('import { refreshModelsOnceAtStartup } from "@/lib/dartbin/startup-model-refresh"'),
    "instrumentation-node.ts lost the startup model refresh import",
  );
  assert.ok(
    instrumentation.includes("refreshModelsOnceAtStartup();"),
    "instrumentation-node.ts no longer calls refreshModelsOnceAtStartup(); new models stay invisible until someone presses Refresh catalog",
  );

  const startupRefresh = await read("lib/dartbin/startup-model-refresh.ts");
  assert.match(
    startupRefresh,
    /if \(started\) return;/,
    "the startup refresh lost its once-per-process guard",
  );
  assert.match(
    startupRefresh,
    /shareModelCatalogRefresh\(\)/,
    "the startup refresh must reuse the catalog pass the Models panel button uses, not a second path",
  );
});

test("the DartBin theme preserves composer geometry and seamless welcome aura", async () => {
  const css = await read("app/dartbin-theme.css");
  assert.match(
    css,
    /\.composer-send-button\s*\{[^}]*width:\s*var\(--composer-send-size\)[^}]*height:\s*var\(--composer-send-size\)/s,
    "the send button must stay circular at --composer-send-size",
  );
  assert.match(
    css,
    /\.chat-composer:not\(\[data-state="steer"\]\):not\(\[data-state="bash"\]\):focus-within\s*\{/,
    "the focus ring must not clobber steer or bash mode borders",
  );
  assert.match(
    css,
    /\.app-main-column:has\(\.new-session-welcome\)\s+\.app-topbar\s*\{/,
    "the welcome topbar must stay transparent so the pastel aura flows to the top",
  );
  assert.match(
    css,
    /\.db-tool-call\s*\{/,
    "app/dartbin-theme.css lost the .db-tool-call card styles",
  );

  const messageView = await read("components/MessageView.tsx");
  assert.match(
    messageView,
    /className="db-tool-call"/,
    "components/MessageView.tsx lost the .db-tool-call className",
  );

  const nativePrefs = await read("src-tauri/src/native_prefs.rs");
  assert.match(
    nativePrefs,
    /LIGHT_WINDOW_BG:\s*Color\s*=\s*Color\(248,\s*249,\s*251,\s*255\)/,
    "src-tauri/src/native_prefs.rs lost the DartBin light splash background",
  );
  assert.match(
    nativePrefs,
    /DARK_WINDOW_BG:\s*Color\s*=\s*Color\(16,\s*16,\s*18,\s*255\)/,
    "src-tauri/src/native_prefs.rs lost the DartBin dark splash background",
  );
});
