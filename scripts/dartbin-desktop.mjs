#!/usr/bin/env node
// Build the DartBin Pi release from a fresh workspace with the local layer.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { piPackageNames } from "./pi-packages.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const scripts = join(root, "scripts");
const args = process.argv.slice(2);
const prepareOnly = args.includes("--prepare-only");
const unsigned = args.includes("--unsigned");
const runtimeIndex = args.indexOf("--runtime");
const runtimeVersion = runtimeIndex === -1 ? undefined : args[runtimeIndex + 1];
const tauriArgs = args.filter((arg, index) =>
  arg !== "--unsigned" && arg !== "--prepare-only" &&
  (runtimeIndex === -1 || (index !== runtimeIndex && index !== runtimeIndex + 1))
);

function resolveTargetArch(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let triple = null;
    if (arg === "--target" || arg === "-t") {
      triple = argv[i + 1] ?? null;
    } else if (arg.startsWith("--target=")) {
      triple = arg.slice("--target=".length);
    }
    if (!triple) continue;
    if (triple.startsWith("x86_64-")) return "x64";
    if (triple.startsWith("aarch64-") || triple.startsWith("arm64-")) return "arm64";
  }
  return process.env.DARTBIN_TARGET_ARCH || process.arch;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { cwd: root, stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Build step failed: ${command} (${result.signal ?? result.status})`);
}

let workspace;
try {
  if (runtimeIndex >= 0 && (!/^\d+\.\d+\.\d+$/.test(runtimeVersion ?? "") || prepareOnly || unsigned || tauriArgs.length > 0)) {
    throw new Error("Usage: npm run desktop:build -- --runtime <Pi version>");
  }
  if (runtimeVersion && !process.env.DARTBIN_PI_RUNTIME_SIGNING_PRIVATE_KEY
      && !process.env.DARTBIN_PI_RUNTIME_SIGNING_PRIVATE_KEY_PATH && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
    throw new Error("Set a DartBin Pi runtime signing key before packaging a runtime.");
  }
  // Next embeds the build directory in its client reference manifests and
  // server config. Assemble outside the checkout and the maintainer's home.
  const buildParent = realpathSync(process.env.DARTBIN_BUILD_TEMP ?? (process.platform === "win32" ? tmpdir() : "/tmp"));
  const privateRoots = [realpathSync(root), realpathSync(homedir())];
  const pathKey = (path) => process.platform === "win32" ? path.toLowerCase() : path;
  if (privateRoots.some((path) =>
    pathKey(buildParent) === pathKey(path) || pathKey(buildParent).startsWith(pathKey(path) + sep))) {
    throw new Error("Set DARTBIN_BUILD_TEMP to a writable build directory outside your home and checkout.");
  }
  workspace = mkdtempSync(join(buildParent, "dartbin-build-"));
  run(process.execPath, [join(scripts, "dartbin-layer.mjs"), "apply", workspace, "--local"]);
  // The public overlay ships its own src-tauri/pi-agent-desktop-package.json for
  // the in-app version badge, and it hard-codes the version at export time.
  // Copy this repository's manifest over it so `bump-pi-agent-desktop-version`
  // stays the single source of truth (v0.1.1 first shipped a UI that still said
  // 0.1.0 for exactly this reason).
  mkdirSync(join(workspace, "src-tauri"), { recursive: true });
  cpSync(
    join(root, "src-tauri", "pi-agent-desktop-package.json"),
    join(workspace, "src-tauri", "pi-agent-desktop-package.json"),
  );
  const targetArch = resolveTargetArch(tauriArgs);
  const buildEnv = {
    ...process.env,
    DARTBIN_APP_DIR: workspace,
    DARTBIN_SKIP_BUILD: "0",
    DARTBIN_TARGET_ARCH: targetArch,
  };
  // Strip Next's serialized config and private signing vars from Node/Next build steps.
  for (const name of Object.keys(buildEnv)) {
    if (/^(?:npm_config_allow_scripts|__NEXT_PRIVATE_.*|(?:TAURI|DARTBIN_PI_RUNTIME)_SIGNING_PRIVATE_KEY(?:_PASSWORD|_PATH)?)$/i.test(name)) {
      delete buildEnv[name];
    }
  }
  if (runtimeVersion) {
    buildEnv.DARTBIN_RUNTIME_STAGING = join(workspace, "runtime");
    const dependencies = await piPackageNames(workspace);
    run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--save-exact", "--no-audit", "--no-fund",
      ...dependencies.map((name) => `${name}@${runtimeVersion}`)], { cwd: workspace, env: buildEnv, shell: process.platform === "win32" });
  } else {
    delete buildEnv.DARTBIN_RUNTIME_STAGING;
  }
  run("npm", ["ci", "--no-audit", "--no-fund"], {
    cwd: workspace, env: buildEnv, shell: process.platform === "win32",
  });
  if (!runtimeVersion) run(process.execPath, [join(scripts, "write-component-versions.mjs")], { env: buildEnv });
  run(process.execPath, [join(scripts, "prepare-desktop.mjs")], { env: buildEnv });
  if (runtimeVersion) {
    run(process.execPath, [join(scripts, "verify-packaged-codemode.mjs")], { env: buildEnv });
    run(process.execPath, [join(scripts, "package-pi-runtime.mjs"), buildEnv.DARTBIN_RUNTIME_STAGING, runtimeVersion]);
  } else if (!prepareOnly) {
    const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
    // In-app updates use our ed25519-signed version.json manifest rather than
    // Tauri's legacy GitHub updater artifacts.
    const config = { bundle: { createUpdaterArtifacts: false } };
    const nativeEnv = { ...buildEnv };
    if (process.env.APPLE_SIGNING_IDENTITY) {
      nativeEnv.APPLE_SIGNING_IDENTITY = process.env.APPLE_SIGNING_IDENTITY;
    }
    const rustFlags = nativeEnv.CARGO_ENCODED_RUSTFLAGS?.split("\u001f")
      ?? (nativeEnv.RUSTFLAGS ?? "").split(/\s+/).filter(Boolean);
    // Rust panic strings include dependency source paths even in stripped binaries.
    const cargoHome = resolve(nativeEnv.CARGO_HOME ?? join(homedir(), ".cargo"));
    rustFlags.push(
      `--remap-path-prefix=${homedir()}=/build/home`,
      `--remap-path-prefix=${cargoHome}=/build/cargo`,
      `--remap-path-prefix=${resolve(root)}=/build/dartbin-pi`,
    );
    nativeEnv.CARGO_ENCODED_RUSTFLAGS = rustFlags.join("\u001f");
    run(process.execPath, [cli, "build", ...tauriArgs, "--config", JSON.stringify(config)], { env: nativeEnv });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (workspace) {
    try {
      rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      console.warn(`Temporary build files remain in ${workspace}.`);
    }
  }
}
