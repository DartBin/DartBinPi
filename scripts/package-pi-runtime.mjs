import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPayloadClean } from "./packaged-payload.mjs";
import { buildRuntimeDownloadTargets, computeOverlayHash } from "./release-components.mjs";

const abi = 1;
const root = fileURLToPath(new URL("..", import.meta.url));
const [stagingPath, version] = process.argv.slice(2);
const osName = { darwin: "macos", linux: "linux", win32: "windows" }[process.platform];
const rawArch = (process.env.DARTBIN_TARGET_ARCH ?? process.arch).trim();
const architecture = { arm64: "aarch64", aarch64: "aarch64", x64: "x86_64", x86_64: "x86_64" }[rawArch];
const key = process.env.DARTBIN_PI_RUNTIME_SIGNING_PRIVATE_KEY;
const keyPath = process.env.DARTBIN_PI_RUNTIME_SIGNING_PRIVATE_KEY_PATH;
if (!stagingPath || !/^\d+\.\d+\.\d+$/.test(version ?? "") || !osName || !architecture) {
  throw new Error("Pass the prepared runtime staging folder and a stable Pi version on a supported target.");
}
if (!key && !keyPath && !process.env.TAURI_SIGNING_PRIVATE_KEY) {
  throw new Error("Set the runtime signing private key before packaging.");
}
const staging = resolve(stagingPath);
const target = `${osName}-${architecture}`;
const server = join(staging, "server");
const scope = join(server, "node_modules", "@earendil-works");
const packages = readdirSync(scope).filter((name) => name.startsWith("pi-"));
for (const name of packages) {
  const pkg = JSON.parse(readFileSync(join(scope, name, "package.json"), "utf8"));
  if (pkg.version !== version) throw new Error(`${name} is ${pkg.version}, expected ${version}.`);
}
if (!packages.includes("pi-coding-agent")) throw new Error("No Pi core in the staged server.");
await assertPayloadClean(server, { label: "Pi runtime for distribution" });

const archiveName = `dartbin-pi-runtime-v${version}-${target}.tar.gz`;
const manifestName = `manifest-${target}.json`;
const output = resolve(process.env.DARTBIN_RUNTIME_OUTPUT_DIR ?? join(root, ".vendor", "pi-runtime"));
mkdirSync(output, { recursive: true });
const temp = mkdtempSync(join(output, ".pack-"));
try {
  const webPin = JSON.parse(readFileSync(join(root, "vendor", "pi-web.pin"), "utf8"));
  const piWebVersion = webPin.version;
  const overlayHash = computeOverlayHash(root);
  const runtimeManifest = join(staging, "dartbin-runtime.json");
  writeFileSync(runtimeManifest, `${JSON.stringify({ abi, version, piWebVersion, overlayHash, target }, null, 2)}\n`);
  const archive = join(temp, archiveName);
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  execFileSync("tar", ["--format=pax", "-czf", archive, "-C", staging, "dartbin-runtime.json", "server"], { env, stdio: "inherit" });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");

  const signerEnv = { ...process.env };
  if (key || keyPath) {
    delete signerEnv.TAURI_SIGNING_PRIVATE_KEY;
    delete signerEnv.TAURI_SIGNING_PRIVATE_KEY_PATH;
    delete signerEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
    if (key) signerEnv.TAURI_SIGNING_PRIVATE_KEY = key;
    if (keyPath) signerEnv.TAURI_SIGNING_PRIVATE_KEY_PATH = keyPath;
    signerEnv.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = process.env.DARTBIN_PI_RUNTIME_SIGNING_PRIVATE_KEY_PASSWORD ?? "";
  }
  const cli = join(root, "node_modules", "@tauri-apps", "cli", "tauri.js");
  execFileSync(process.execPath, [cli, "signer", "sign", "--app-version", version, archive], { env: signerEnv });

  const extraMirrors = (process.env.DARTBIN_RUNTIME_MIRROR_URLS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const { url, mirrors } = buildRuntimeDownloadTargets({
    abi,
    archiveName,
    primaryUrl: process.env.DARTBIN_RUNTIME_PRIMARY_URL,
    mirrorUrls: extraMirrors,
  });
  const manifest = {
    version,
    piWebVersion,
    overlayHash,
    url,
    mirrors,
    sha256,
    signature: readFileSync(`${archive}.sig`, "utf8").trim(),
  };
  writeFileSync(join(temp, manifestName), `${JSON.stringify(manifest, null, 2)}\n`);
  for (const file of [archiveName, `${archiveName}.sig`, manifestName]) {
    renameSync(join(temp, file), join(output, file));
  }
  console.log(`Packaged Pi runtime v${version} for ${target} in ${output}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
