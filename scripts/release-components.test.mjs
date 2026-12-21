import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildRuntimeDownloadTargets,
  compareVersions,
  computeOverlayHash,
  createComponentManifest,
  isReleasePinValid,
  nextDesktopVersion,
  nextPatchVersion,
  normalizeVersion,
} from "./release-components.mjs";

test("normalizes GitHub release tags", () => {
  assert.equal(normalizeVersion("v0.81.1"), "0.81.1");
  assert.equal(normalizeVersion("0.7.17"), "0.7.17");
  assert.throws(() => normalizeVersion("latest"), /Invalid release version/);
});

test("compares stable and prerelease versions", () => {
  assert.equal(compareVersions("0.81.1", "0.81.0"), 1);
  assert.equal(compareVersions("0.81", "0.81.0"), 0);
  assert.equal(compareVersions("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareVersions("1.0.0", "1.0.0-rc.10"), 1);
});

test("bumps the patch version", () => {
  assert.equal(nextPatchVersion("v0.1.0"), "0.1.1");
  assert.equal(nextPatchVersion("1.2"), "1.2.1");
});

test("never reuses a released version, including a prerelease", () => {
  assert.equal(nextDesktopVersion("0.7.3", ["0.7.2", "0.7.3"]), "0.7.4");
  // 0.7.4 is prepared locally but not released yet: another sync keeps it.
  assert.equal(nextDesktopVersion("0.7.4", ["0.7.2", "0.7.3"]), "0.7.4");
  assert.equal(nextDesktopVersion("0.7.4", ["0.7.3", "0.7.4"]), "0.7.5");
  assert.equal(nextDesktopVersion("0.7.3", ["0.7.2", "0.7.3", "0.7.4-rc.1"]), "0.7.5");
});

test("only accepts explicit pins for the exact bundled component version", () => {
  assert.equal(isReleasePinValid({ version: "0.8.7", reason: "Fork compatibility review" }, "0.8.7"), true);
  assert.equal(isReleasePinValid({ version: "0.8.8", reason: "Wrong version" }, "0.8.7"), false);
  assert.equal(isReleasePinValid({ version: "0.8.7", reason: "" }, "0.8.7"), false);
});

test("writes an auditable three-component manifest", () => {
  assert.deepEqual(
    createComponentManifest({ "pi-agent-desktop": "0.1.0", pi: "0.81.1", "pi-web": "0.7.17" }),
    {
      schemaVersion: 1,
      appVersion: "0.1.0",
      components: [
        { id: "pi-agent-desktop", repository: "DartBin/DartBinPi", version: "0.1.0" },
        { id: "pi", repository: "earendil-works/pi", version: "0.81.1" },
        { id: "pi-web", repository: "agegr/pi-web", version: "0.7.17" },
      ],
    },
  );
  assert.equal(
    createComponentManifest(
      { "pi-agent-desktop": "0.1.4", pi: "1.10.0", "pi-web": "0.23.0" },
      undefined,
      { overlayHash: "18D92932C26F20A0" },
    ).overlayHash,
    "18d92932c26f20a0",
  );
});

test("computeOverlayHash is deterministic, ignores OS metadata, and is sensitive to layer edits", () => {
  const dir = mkdtempSync(join(tmpdir(), "dartbin-overlay-hash-"));
  try {
    mkdirSync(join(dir, "layer", "files"), { recursive: true });
    writeFileSync(join(dir, "layer", "files", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(dir, "layer", "files", "B.ts"), "export const B = 1;\n");
    const first = computeOverlayHash(dir);
    assert.match(first, /^[0-9a-f]{16}$/);
    assert.equal(computeOverlayHash(dir), first);

    // macOS Finder and Windows Explorer metadata files must not perturb overlayHash.
    writeFileSync(join(dir, "layer", ".DS_Store"), "finder-meta");
    writeFileSync(join(dir, "layer", "files", "._a.ts"), "apple-double");
    writeFileSync(join(dir, "layer", "files", "Thumbs.db"), "win-thumbs");
    assert.equal(computeOverlayHash(dir), first);

    writeFileSync(join(dir, "layer", "files", "a.ts"), "export const a = 2;\n");
    assert.notEqual(computeOverlayHash(dir), first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildRuntimeDownloadTargets prefers dartbin.online first with deduplicated fallback mirrors", () => {
  const defaults = buildRuntimeDownloadTargets({
    abi: 1,
    archiveName: "dartbin-pi-runtime-v1.10.0-windows-x86_64.tar.gz",
  });
  assert.equal(
    defaults.url,
    "https://dartbin.online/dartbin-pi/runtime/v1/dartbin-pi-runtime-v1.10.0-windows-x86_64.tar.gz",
  );
  assert.deepEqual(defaults.mirrors, [
    "https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v1/dartbin-pi-runtime-v1.10.0-windows-x86_64.tar.gz",
  ]);

  const overridden = buildRuntimeDownloadTargets({
    abi: 1,
    archiveName: "a.tar.gz",
    primaryUrl: "https://gitee.com/nmdev2_admin/dart-bin-pi/releases/download/pi-runtime-v1/a.tar.gz",
    mirrorUrls: [
      "https://dartbin.online/dartbin-pi/runtime/v1/a.tar.gz",
      "https://gitee.com/nmdev2_admin/dart-bin-pi/releases/download/pi-runtime-v1/a.tar.gz",
    ],
  });
  assert.equal(
    overridden.url,
    "https://gitee.com/nmdev2_admin/dart-bin-pi/releases/download/pi-runtime-v1/a.tar.gz",
  );
  assert.deepEqual(overridden.mirrors, [
    "https://dartbin.online/dartbin-pi/runtime/v1/a.tar.gz",
    "https://github.com/DartBin/DartBinPi/releases/download/pi-runtime-v1/a.tar.gz",
  ]);
});
