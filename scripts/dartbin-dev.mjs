#!/usr/bin/env node
// Assemble the pinned pi-web checkout and run the DartBin overlay in isolation.
//   node scripts/dartbin-dev.mjs [--local] [--port 30141]
//   node scripts/dartbin-dev.mjs --build
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const vendor = join(rootDir, ".vendor");
const args = process.argv.slice(2);
const mode = args.includes("--build") ? "build" : "dev";
const includeLocal = args.includes("--local") || process.env.DARTBIN_DEV_LOCAL === "1";
const portIndex = args.indexOf("--port");
const port = portIndex >= 0 ? args[portIndex + 1] : "30141";

const env = { ...process.env };
delete env.__NEXT_PRIVATE_STANDALONE_CONFIG;
delete env.__NEXT_PRIVATE_ORIGIN;
delete env.NODE_ENV;
for (const name of Object.keys(env)) {
  if (name.toLowerCase() === "npm_config_allow_scripts") delete env[name];
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, env, stdio: "inherit" });
    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", terminate);
      if (code === 0 || signal === "SIGINT" || signal === "SIGTERM") resolve(code ?? 130);
      else reject(new Error(`${command} failed (${signal ?? code})`));
    });
  });
}

mkdirSync(vendor, { recursive: true });
// When invoked by Tauri, the outer launcher owns this directory because
// the CLI may stop its before-dev hook before the hook can clean up.
const managedTarget = process.env.DARTBIN_DEV_WORKSPACE;
const target = managedTarget ?? mkdtempSync(join(vendor, "dev-"));
let keepBuild = false;
try {
  const applied = await run(process.execPath, [
    join(rootDir, "scripts", "dartbin-layer.mjs"), "apply", target, ...(includeLocal ? ["--local"] : []),
  ], { cwd: rootDir });
  if (applied === 0) {
    mkdirSync(join(target, "src-tauri"), { recursive: true });
    cpSync(
      join(rootDir, "src-tauri", "pi-agent-desktop-package.json"),
      join(target, "src-tauri", "pi-agent-desktop-package.json"),
    );
  }
  if (applied === 0 && await run("npm", ["ci", "--no-audit", "--no-fund"], {
    cwd: target,
    shell: process.platform === "win32",
  }) === 0) {
    const next = join(target, "node_modules", "next", "dist", "bin", "next");
    // Use the same bundler as the desktop build. The pinned overlay's font
    // imports can fail in Turbopack and leave a dev window on the error page.
    const nextArgs = [mode, "--webpack", ...(mode === "dev" ? ["-H", "127.0.0.1", "-p", port] : [])];
    keepBuild = await run(process.execPath, [next, ...nextArgs], { cwd: target }) === 0 && mode === "build";
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  if (!keepBuild && !managedTarget) {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      console.warn(`Temporary development files remain in ${target}.`);
    }
  }
}
