import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  buildMirrorCandidateUrls,
  cancelMagpieBackgroundTask,
  checkMagpieLatestRelease,
  classifyMagpieInstallMethod,
  cleanMagpieConflicts,
  compareMagpieVersions,
  detectMagpieConflicts,
  downloadOfficialMagpieBinary,
  fetchAndStreamToFile,
  getMagpieTaskSnapshot,
  hasExpectedBinaryMagic,
  inspectMagpieStatus,
  parseMacScutilProxyOutput,
  parseMagpieVersionOutput,
  parseOfficialMirrorManifest,
  pickMagpieReleaseAsset,
  replaceBinaryAtomically,
  setMagpiePluginEnabled,
  startMagpieBackgroundTask,
  validateLocalMagpieBinary,
} = await jiti.import("./magpie-plugin.ts");

test("magpie-plugin: parses CLI version output and compares 3/4-part versions", () => {
  assert.equal(parseMagpieVersionOutput("magpie 0.1.6541\n"), "0.1.6541");
  assert.equal(parseMagpieVersionOutput("magpie v0.2.10"), "0.2.10");
  assert.equal(compareMagpieVersions("0.1.6548", "0.1.6541"), 1);
  assert.equal(compareMagpieVersions("0.1.6541", "0.1.6541"), 0);
  assert.equal(compareMagpieVersions("0.1.6500", "0.1.6541"), -1);

  assert.equal(classifyMagpieInstallMethod("/Users/demo/.local/bin/magpie"), "script");
  assert.equal(classifyMagpieInstallMethod("/opt/homebrew/bin/magpie"), "homebrew");
  assert.equal(classifyMagpieInstallMethod("C:\\Users\\demo\\scoop\\shims\\magpie.exe"), "scoop");
});

test("magpie-plugin: picks platform release asset and extracts SHA-256 digest", () => {
  const digestArm = "a".repeat(64);
  const digestWin = "b".repeat(64);
  const release = {
    tag_name: "v0.1.6550",
    body: `Files:\n- magpie-cli-darwin-arm64 sha256:${digestArm}\n- magpie-windows-amd64.exe sha256:${digestWin}`,
    assets: [
      {
        name: "magpie-cli-darwin-arm64",
        browser_download_url: "https://example.com/magpie-cli-darwin-arm64",
      },
      {
        name: "magpie-windows-amd64.exe",
        browser_download_url: "https://example.com/magpie-windows-amd64.exe",
        digest: `sha256:${digestWin}`,
      },
    ],
  };

  const macAsset = pickMagpieReleaseAsset(release, "darwin", "arm64");
  assert.deepEqual(macAsset, {
    assetName: "magpie-cli-darwin-arm64",
    assetUrl: "https://example.com/magpie-cli-darwin-arm64",
    assetSha256: digestArm,
  });

  const winAsset = pickMagpieReleaseAsset(release, "win32", "x64");
  assert.deepEqual(winAsset, {
    assetName: "magpie-windows-amd64.exe",
    assetUrl: "https://example.com/magpie-windows-amd64.exe",
    assetSha256: digestWin,
  });
});

test("magpie-plugin: inspects native wiring, cleans conflicts, and pauses/resumes preserving sessionAffinity", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "dartbin-magpie-test-"));
  try {
    const agentDir = join(tempRoot, ".pi", "agent");
    const binDir = join(tempRoot, ".local", "bin");
    mkdirSync(join(agentDir, "extensions"), { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const fakeBin = join(binDir, "magpie");
    writeFileSync(fakeBin, "#!/bin/sh\necho 'magpie 0.1.6541'\n", { mode: 0o755 });
    writeFileSync(join(agentDir, "extensions", "magpie.ts"), "// official magpie extension\n");

    writeFileSync(
      join(agentDir, "settings.json.before-magpie"),
      JSON.stringify({ defaultProvider: "deepseek", defaultModel: "deepseek-v4-pro" }, null, 2),
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify(
        {
          packages: [
            "npm:pi-magpie",
            "../../.local/node/lib/node_modules/@jmfederico/pi-web/dist/pi-packages/relays",
            "npm:@scope/valid-keep-plugin",
          ],
          defaultProvider: "magpie",
          defaultModel: "workbuddy/balanced-model",
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify(
        {
          providers: {
            magpie: {
              api: "openai-completions",
              apiKey: "magpie-pi",
              baseUrl: "http://127.0.0.1:3425/v1",
              compat: { sendSessionAffinityHeaders: true },
              name: "magpie",
              models: [
                { id: "workbuddy/balanced-model", name: "Balanced" },
                { id: "auto/glm-5.3-flash", name: "GLM 5.3 Flash" },
              ],
            },
            deepseek: {
              api: "openai-completions",
              baseUrl: "https://api.deepseek.com",
              models: [{ id: "deepseek-v4-pro" }],
            },
          },
        },
        null,
        2,
      ),
    );

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        data: [
          { id: "workbuddy/balanced-model", name: "Balanced" },
          { id: "auto/glm-5.3-flash", name: "GLM 5.3 Flash" },
          { id: "auto/qwen4-local", name: "Qwen4 Local" },
        ],
      }),
    });

    const initial = await inspectMagpieStatus({
      agentDir,
      platform: "darwin",
      home: tempRoot,
      env: { PATH: binDir },
      fetchImpl: mockFetch,
      binaryVersionReader: async () => "0.1.6541",
    });

    assert.equal(initial.binaryInstalled, true);
    assert.equal(initial.installedVersion, "0.1.6541");
    assert.equal(initial.wiredInModels, true);
    assert.equal(initial.sessionAffinityEnabled, true);
    assert.equal(initial.extensionPresent, true);
    assert.equal(initial.gatewayOnline, true);
    assert.equal(initial.configuredModelCount, 2);
    assert.equal(initial.liveModelCount, 3);
    assert.equal(initial.conflicts.length, 2, "detects both npm:pi-magpie and broken relative path");

    // Clean conflicts while keeping npm:@scope/valid-keep-plugin intact.
    const cleaned = await cleanMagpieConflicts({ cwd: tempRoot, agentDir });
    assert.equal(cleaned.cleanedCount, 2);
    assert.deepEqual(detectMagpieConflicts(agentDir), []);
    const afterCleanSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    assert.deepEqual(afterCleanSettings.packages, ["npm:@scope/valid-keep-plugin"]);

    // Pause (disable) Magpie integration: restores before-magpie defaults and parks extension.
    const pausedStatus = await setMagpiePluginEnabled(false, {
      agentDir,
      cwd: tempRoot,
      fetchImpl: mockFetch,
    });
    assert.equal(pausedStatus.wiredInModels, false);
    assert.equal(pausedStatus.paused, true);
    assert.equal(pausedStatus.extensionPresent, false);
    assert.equal(pausedStatus.extensionPaused, true);
    assert.equal(pausedStatus.defaultProvider, "deepseek");
    assert.equal(existsSync(join(agentDir, "extensions", "magpie.ts.disabled")), true);

    // Re-enable (resume) Magpie integration: restores providers.magpie + sendSessionAffinityHeaders + syncs 3rd live model!
    const resumedStatus = await setMagpiePluginEnabled(true, {
      agentDir,
      cwd: tempRoot,
      fetchImpl: mockFetch,
    });
    assert.equal(resumedStatus.wiredInModels, true);
    assert.equal(resumedStatus.paused, false);
    assert.equal(resumedStatus.sessionAffinityEnabled, true);
    assert.equal(resumedStatus.extensionPresent, true);
    assert.equal(resumedStatus.configuredModelCount, 3, "live 3rd model auto-synced on resume");
    assert.equal(resumedStatus.defaultProvider, "magpie");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("magpie-plugin: Windows binary replacement prefers graceful stop and retries lock after forceKill", async () => {
  const lockErr = (code) => Object.assign(new Error(`locked (${code})`), { code });

  // Case 1: graceful stop releases lock -> never invokes forceKill
  {
    let attempts = 0;
    let gracefulCalls = 0;
    let killCalls = 0;
    await replaceBinaryAtomically("C:\\tmp\\magpie.tmp", "C:\\bin\\magpie.exe", {
      platform: "win32",
      retryDelaysMs: [1, 2, 3],
      sleepFn: async () => {},
      stopGraceful: async () => { gracefulCalls += 1; },
      forceKill: async () => { killCalls += 1; },
      renameFn: () => {
        attempts += 1;
        if (attempts === 1) throw lockErr("EPERM");
      },
    });
    assert.equal(gracefulCalls, 1);
    assert.equal(killCalls, 0);
    assert.equal(attempts, 2);
  }

  // Case 2: stays locked after graceful stop -> escalates to forceKill and succeeds on backoff retry
  {
    let attempts = 0;
    let gracefulCalls = 0;
    let killCalls = 0;
    const sleeps = [];
    await replaceBinaryAtomically("C:\\tmp\\magpie.tmp", "C:\\bin\\magpie.exe", {
      platform: "win32",
      retryDelaysMs: [10, 20, 30],
      sleepFn: async (ms) => { sleeps.push(ms); },
      stopGraceful: async () => { gracefulCalls += 1; },
      forceKill: async () => { killCalls += 1; },
      renameFn: () => {
        attempts += 1;
        if (attempts <= 3) throw lockErr(attempts === 3 ? "EBUSY" : "EPERM");
      },
    });
    assert.equal(gracefulCalls, 1);
    assert.equal(killCalls, 1);
    assert.equal(attempts, 4);
    assert.deepEqual(sleeps, [10, 10, 20]);
  }

  // Case 3: non-lock errors or non-Windows rethrow immediately without stopping processes
  {
    let gracefulCalls = 0;
    await assert.rejects(
      () =>
        replaceBinaryAtomically("/tmp/magpie.tmp", "/usr/local/bin/magpie", {
          platform: "darwin",
          stopGraceful: async () => { gracefulCalls += 1; },
          renameFn: () => { throw lockErr("EPERM"); },
        }),
      /EPERM/,
    );
    assert.equal(gracefulCalls, 0);
  }
});

test("checkMagpieLatestRelease falls back to github.com web redirect and SHA256SUMS when API returns 403", async () => {
  const hash = "124c68e824027884878e0dfd328f3152d4fdc747a5fbf9ce5d0b30d1903568f3";
  const mockFetch = async (url) => {
    const target = String(url);
    if (target.startsWith("https://api.github.com/")) {
      return new Response("API rate limit exceeded", { status: 403 });
    }
    if (target === "https://github.com/yetone/magpie-releases/releases/latest") {
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://github.com/yetone/magpie-releases/releases/tag/v0.1.6631",
        },
      });
    }
    if (target === "https://github.com/yetone/magpie-releases/releases/download/v0.1.6631/SHA256SUMS") {
      return new Response(
        `${hash}  magpie-cli-windows-amd64.exe\n${"a".repeat(64)}  magpie-cli-darwin-arm64\n`,
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const result = await checkMagpieLatestRelease({
    installedVersion: "0.1.6600",
    platform: "win32",
    arch: "x64",
    fetchImpl: mockFetch,
  });

  assert.equal(result.error, undefined);
  assert.equal(result.latestVersion, "0.1.6631");
  assert.equal(result.updateAvailable, true);
  assert.equal(result.releaseUrl, "https://github.com/yetone/magpie-releases/releases/tag/v0.1.6631");
  assert.equal(result.assetName, "magpie-cli-windows-amd64.exe");
  assert.equal(
    result.assetUrl,
    "https://github.com/yetone/magpie-releases/releases/download/v0.1.6631/magpie-cli-windows-amd64.exe",
  );
  assert.equal(result.assetSha256, hash);
});

test("checkMagpieLatestRelease falls back to expanded_assets HTML when SHA256SUMS is missing", async () => {
  const hash = "b".repeat(64);
  const mockFetch = async (url) => {
    const target = String(url);
    if (target.startsWith("https://api.github.com/")) {
      throw new Error("socket hang up");
    }
    if (target === "https://github.com/yetone/magpie-releases/releases/latest") {
      return new Response(null, {
        status: 302,
        headers: {
          location: "/yetone/magpie-releases/releases/tag/v0.2.0",
        },
      });
    }
    if (target === "https://github.com/yetone/magpie-releases/releases/download/v0.2.0/SHA256SUMS") {
      return new Response("missing", { status: 404 });
    }
    if (target === "https://github.com/yetone/magpie-releases/releases/expanded_assets/v0.2.0") {
      return new Response(
        `<ul><li><a href="/yetone/magpie-releases/releases/download/v0.2.0/magpie-cli-windows-amd64.exe">magpie-cli-windows-amd64.exe</a><span>sha256:${hash}</span></li></ul>`,
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const result = await checkMagpieLatestRelease({
    installedVersion: null,
    platform: "win32",
    arch: "x64",
    fetchImpl: mockFetch,
  });

  assert.equal(result.error, undefined);
  assert.equal(result.latestVersion, "0.2.0");
  assert.equal(result.assetName, "magpie-cli-windows-amd64.exe");
  assert.equal(result.assetSha256, hash);
});

test("downloadOfficialMagpieBinary streams binary, verifies SHA-256, and falls back when API times out", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "dartbin-magpie-dl-"));
  try {
    const payload = Buffer.alloc(128 * 1024, 0x42);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const targetPath = join(tempRoot, ".local", "bin", "magpie");

    const mockFetchOk = async (url) => {
      const target = String(url);
      if (target.startsWith("https://api.github.com/")) {
        const abortErr = new Error("The operation was aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (target === "https://github.com/yetone/magpie-releases/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://github.com/yetone/magpie-releases/releases/tag/v0.1.6749" },
        });
      }
      if (target === "https://github.com/yetone/magpie-releases/releases/download/v0.1.6749/SHA256SUMS") {
        return new Response(`${sha256}  magpie-cli-darwin-arm64\n`, { status: 200 });
      }
      if (target === "https://github.com/yetone/magpie-releases/releases/download/v0.1.6749/magpie-cli-darwin-arm64") {
        return new Response(payload, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await downloadOfficialMagpieBinary({
      targetPath,
      platform: "darwin",
      arch: "arm64",
      fetchImpl: mockFetchOk,
    });
    assert.equal(res.binaryPath, targetPath);
    assert.equal(res.version, "0.1.6749");
    assert.deepEqual(readFileSync(targetPath), payload);

    // Mismatched SHA-256 must fail and leave no temp file behind.
    const badTarget = join(tempRoot, "bad", "magpie");
    const mockFetchBad = async (url) => {
      const target = String(url);
      if (target.endsWith("SHA256SUMS")) {
        return new Response(`${"0".repeat(64)}  magpie-cli-darwin-arm64\n`, { status: 200 });
      }
      return mockFetchOk(url);
    };
    await assert.rejects(
      () =>
        downloadOfficialMagpieBinary({
          targetPath: badTarget,
          platform: "darwin",
          arch: "arm64",
          fetchImpl: mockFetchBad,
        }),
      /SHA-256/,
    );
    assert.equal(existsSync(badTarget), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("parseMacScutilProxyOutput resolves HTTPS, HTTP, and SOCKS system proxies", () => {
  assert.equal(
    parseMacScutilProxyOutput("<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7891\n  HTTPSProxy : 127.0.0.1\n}\n"),
    "http://127.0.0.1:7891",
  );
  assert.equal(
    parseMacScutilProxyOutput("  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : 127.0.0.1\n"),
    "http://127.0.0.1:8080",
  );
  assert.equal(
    parseMacScutilProxyOutput("  SOCKSEnable : 1\n  SOCKSPort : 7892\n  SOCKSProxy : ::1\n"),
    "socks5h://[::1]:7892",
  );
  assert.equal(parseMacScutilProxyOutput("  HTTPEnable : 0\n  HTTPSEnable : 0\n"), null);
});

test("buildMirrorCandidateUrls requires a pinned 64-hex SHA-256 and parseOfficialMirrorManifest validates schema", () => {
  const assetUrl = "https://github.com/yetone/magpie-releases/releases/download/v0.1.6763/magpie-cli-windows-amd64.exe";
  const hash = "a".repeat(64);
  assert.deepEqual(buildMirrorCandidateUrls(assetUrl, null, ["https://gh-proxy.org/"]), []);
  assert.deepEqual(buildMirrorCandidateUrls(assetUrl, "not-a-hash", ["https://gh-proxy.org/"]), []);
  assert.deepEqual(
    buildMirrorCandidateUrls(assetUrl, hash, ["https://gh-proxy.org", "https://gh-proxy.com/"]),
    [
      { label: "gh-proxy.org 镜像", url: `https://gh-proxy.org/${assetUrl}` },
      { label: "gh-proxy.com 镜像", url: `https://gh-proxy.com/${assetUrl}` },
    ],
  );

  assert.deepEqual(
    parseOfficialMirrorManifest(
      {
        version: "v0.1.6763",
        assets: {
          "magpie-cli-windows-amd64.exe": {
            url: "https://cdn.example.com/magpie.exe",
            sha256: hash,
            size: 123456,
          },
        },
      },
      "magpie-cli-windows-amd64.exe",
    ),
    {
      version: "0.1.6763",
      asset: { url: "https://cdn.example.com/magpie.exe", sha256: hash, size: 123456 },
    },
  );
  assert.equal(
    parseOfficialMirrorManifest(
      { assets: { "magpie-cli-windows-amd64.exe": { url: "http://insecure.example/x", sha256: hash } } },
      "magpie-cli-windows-amd64.exe",
    ).asset,
    null,
  );
});

test("fetchAndStreamToFile aborts on mid-stream stall and downloadOfficialMagpieBinary falls back to verified mirror", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "dartbin-magpie-stall-"));
  try {
    const stalledDest = join(tempRoot, "stalled.bin");
    const stallingFetch = async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
          // Intentionally never closes or enqueues further chunks to simulate mid-stream hang.
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": "1024" } });
    };

    await assert.rejects(
      () => fetchAndStreamToFile(stallingFetch, "https://example.com/bin", stalledDest, {
        stallTimeoutMs: 80,
        connectTimeoutMs: 500,
        maxTotalMs: 2000,
      }),
      /停滞超时/,
    );

    const payload = Buffer.alloc(128 * 1024, 0x5a);
    const sha256 = createHash("sha256").update(payload).digest("hex");
    const targetPath = join(tempRoot, "magpie.exe");
    const seenUrls = [];

    const mockFetch = async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.startsWith("https://api.github.com/")) {
        return new Response("rate limited", { status: 403 });
      }
      if (s === "https://github.com/yetone/magpie-releases/releases/latest") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://github.com/yetone/magpie-releases/releases/tag/v0.1.6763" },
        });
      }
      if (s.endsWith("/SHA256SUMS")) {
        return new Response(`${sha256}  magpie-cli-windows-amd64.exe\n`, { status: 200 });
      }
      if (s.startsWith("https://github.com/")) {
        return new Response("bad gateway", { status: 502 });
      }
      if (s.startsWith("https://gh-proxy.org/https://github.com/")) {
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.length) } });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await downloadOfficialMagpieBinary({
      targetPath,
      platform: "win32",
      arch: "x64",
      fetchImpl: mockFetch,
      mirrorPrefixes: ["https://gh-proxy.org/"],
    });
    assert.equal(res.sourceLabel, "gh-proxy.org 镜像");
    assert.deepEqual(readFileSync(targetPath), payload);
    assert.ok(seenUrls.some((u) => u.startsWith("https://gh-proxy.org/")));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("validateLocalMagpieBinary checks executable magic bytes and background task cancels cleanly", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "dartbin-magpie-local-"));
  try {
    assert.equal(hasExpectedBinaryMagic(new Uint8Array([0x4d, 0x5a, 0x90, 0x00]), "win32"), true);
    assert.equal(hasExpectedBinaryMagic(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]), "darwin"), true);
    assert.equal(hasExpectedBinaryMagic(new Uint8Array([0x7f, 0x45, 0x4c, 0x46]), "linux"), true);
    assert.equal(hasExpectedBinaryMagic(new Uint8Array([0x3c, 0x68, 0x74, 0x6d]), "win32"), false);

    const badHtml = join(tempRoot, "error.exe");
    writeFileSync(badHtml, "<html>".padEnd(120 * 1024, " "));
    assert.throws(() => validateLocalMagpieBinary(badHtml, "win32"), /格式与当前系统不匹配/);

    const goodWin = join(tempRoot, "magpie.exe");
    const winBuf = Buffer.alloc(120 * 1024, 0);
    winBuf[0] = 0x4d;
    winBuf[1] = 0x5a;
    writeFileSync(goodWin, winBuf);
    assert.equal(validateLocalMagpieBinary(goodWin, "win32").size, winBuf.length);

    // Start a hanging background task and confirm cancel transitions state cleanly.
    const hangingFetch = async (_url, init) => {
      await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return new Response("never", { status: 200 });
    };
    const started = startMagpieBackgroundTask("install", {
      agentDir: join(tempRoot, "agent"),
      fetchImpl: hangingFetch,
    });
    assert.equal(started.running, true);
    assert.equal(getMagpieTaskSnapshot().running, true);
    const cancelled = cancelMagpieBackgroundTask();
    assert.equal(cancelled.running, false);
    assert.equal(cancelled.stage, "cancelled");
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
