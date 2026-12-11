import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const tauriCli = require.resolve("@tauri-apps/cli/tauri.js");
const args = process.argv.slice(2);
const root = fileURLToPath(new URL("..", import.meta.url));
const vendor = join(root, ".vendor");
mkdirSync(vendor, { recursive: true });
const workspace = mkdtempSync(join(vendor, "dev-"));

const child = spawn(process.execPath, [tauriCli, "dev", ...args.filter((arg) => arg !== "--local")], {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    DARTBIN_DEV_WORKSPACE: workspace,
    DARTBIN_DEV_LOCAL: args.includes("--local") ? "1" : "0",
    PI_DESKTOP_API_TOKEN: randomBytes(32).toString("hex"),
  },
});

let requestedExitCode;
const interrupt = () => {
  requestedExitCode ??= 130;
  child.kill("SIGINT");
};
const terminate = () => {
  requestedExitCode ??= 143;
  child.kill("SIGTERM");
};
process.on("SIGINT", interrupt);
process.on("SIGTERM", terminate);

child.once("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});

child.once("close", (code, signal) => {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", terminate);
  try {
    rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.warn(`Temporary development files remain in ${workspace}.`);
  }
  process.exitCode = requestedExitCode ?? code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
});
