#!/usr/bin/env node
// Bump the app version in the three files the release gate cross-checks.
//
//   node scripts/bump-pi-agent-desktop-version.mjs patch   # 0.1.0 -> 0.1.1
//   node scripts/bump-pi-agent-desktop-version.mjs minor   # 0.1.0 -> 0.2.0
//   node scripts/bump-pi-agent-desktop-version.mjs major   # 0.1.0 -> 1.0.0
//   node scripts/bump-pi-agent-desktop-version.mjs 0.3.0  # explicit
//
// Deliberately offline: this is our own release line. The script must never ask
// another repository which version to use, because that would let a forgotten
// upstream move our version number (abcwyc's 0.9.x release train did exactly
// that). After bumping, refresh src-tauri/resources/component-versions.json with
// `npm run release:manifest`.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareVersions, normalizeVersion, rootDir } from "./release-components.mjs";

const packagePath = join(rootDir, "src-tauri", "pi-agent-desktop-package.json");
const cargoPath = join(rootDir, "src-tauri", "Cargo.toml");
const lockPath = join(rootDir, "src-tauri", "Cargo.lock");

const desktopPackage = JSON.parse(await readFile(packagePath, "utf8"));
const current = normalizeVersion(desktopPackage.version);

function bump(currentVersion, kind) {
  const [core] = currentVersion.split("-");
  const numbers = core.split(".").map(Number);
  while (numbers.length < 3) numbers.push(0);
  const [major, minor, patch] = numbers;
  if (kind === "major") return `${major + 1}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  if (kind === "patch") return `${major}.${minor}.${patch + 1}`;
  return normalizeVersion(kind);
}

const requested = process.argv[2] ?? "patch";
if (!["major", "minor", "patch"].includes(requested)) {
  // An explicit version, which normalizeVersion validates.
  normalizeVersion(requested);
}
const next = bump(current, requested);
if (compareVersions(next, current) <= 0) {
  console.error(`Refusing to bump ${current} -> ${next}: the release tag would already exist.`);
  process.exit(1);
}

desktopPackage.version = next;
const packageJson = `${JSON.stringify(desktopPackage, null, 2)}\n`;
await writeFile(packagePath, packageJson);

// Keep the public overlay copy in sync so direct `dartbin-layer apply` shows the current version.
const overlayPackagePath = join(rootDir, "layer", "files", "src-tauri", "pi-agent-desktop-package.json");
if (existsSync(overlayPackagePath)) {
  await writeFile(overlayPackagePath, packageJson);
}

const cargo = await readFile(cargoPath, "utf8");
await writeFile(cargoPath, cargo.replace(/^(version\s*=\s*")[^"]+("\s*)$/m, `$1${next}$2`));

const lock = await readFile(lockPath, "utf8");
await writeFile(
  lockPath,
  lock.replace(/(name = "pi-agent-desktop"\nversion = ")[^"]+("\n)/, `$1${next}$2`),
);

console.log(`pi-agent-desktop ${current} -> ${next}`);
console.log("The desktop build regenerates src-tauri/resources/component-versions.json from the assembled workspace.");
