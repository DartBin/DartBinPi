#!/usr/bin/env node
// Assemble the pinned pi-web source with the public overlay and, on request,
// local release patches. Only the public overlay can be exported.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pin = JSON.parse(readFileSync(join(root, "vendor", "pi-web.pin"), "utf8"));
const baseRef = `refs/dartbin/pi-web/${pin.tag}`;
const publicPatch = join(root, "layer", "patches", "0001-dartbin-layer.patch");
const dependencyDir = join(root, "layer", "npm");
const dependencyLock = join(dependencyDir, "package-lock.json");
const privateDir = join(root, ".dartbin-local", "patches");
const maxBuffer = 512 * 1024 * 1024;
// Windows checkouts normally run with core.autocrlf=true, and `git apply` then
// rewrites every added line to CRLF. That makes the assembled tree differ from
// the macOS one (and from the patches themselves), so pin the setting for every
// git call this script makes.
const git = (args, cwd = root, input) =>
  execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, input, maxBuffer });

function resolveBase() {
  try {
    git(["rev-parse", "--verify", "--quiet", `${pin.commit}^{commit}`]);
  } catch {
    git(["fetch", "--no-tags", `https://github.com/${pin.repository}.git`, `refs/tags/${pin.tag}:${baseRef}`]);
    const fetched = git(["rev-parse", `${baseRef}^{commit}`]).toString().trim();
    if (fetched !== pin.commit) throw new Error(`${pin.tag} no longer points to the pinned upstream commit.`);
  }
  return pin.commit;
}

function assertPublicPatch(patch) {
  const source = patch.toString();
  if (/^(?:\+[^+]|diff --git ).*\.dartbin-local\//m.test(source)) {
    throw new Error("Refusing to export private layer references into the public patch.");
  }
  if (/^diff --git a\/package(?:-lock)?\.json /m.test(source)) {
    throw new Error("Keep npm dependency changes in layer/npm.");
  }
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function addDartBinDependencies(target) {
  const packagePath = join(target, "package.json");
  const manifest = readJson(packagePath);
  manifest.dependencies = {
    ...manifest.dependencies,
    ...readJson(join(dependencyDir, "dependencies.json")),
  };
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function copyDependencyLock(target, manifest) {
  const lock = readJson(dependencyLock);
  const entry = lock.packages?.[""];
  const matchingFields = ["name", "version", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
  if (!entry || !matchingFields.every((field) => isDeepStrictEqual(manifest[field], entry[field]))) {
    throw new Error("The DartBin lockfile is out of date. Run node scripts/dartbin-layer.mjs lock.");
  }
  copyFileSync(dependencyLock, join(target, "package-lock.json"));
}

function regenerateDependencyLock() {
  const target = mkdtempSync(join(tmpdir(), "dartbin-dependency-lock-"));
  try {
    const base = resolveBase();
    for (const file of ["package.json", "package-lock.json"]) {
      writeFileSync(join(target, file), git(["show", `${base}:${file}`]));
    }
    addDartBinDependencies(target);
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
      cwd: target, stdio: "inherit", shell: process.platform === "win32",
    });
    copyFileSync(join(target, "package-lock.json"), dependencyLock);
    console.log(`Generated ${relative(root, dependencyLock)} from ${pin.tag}.`);
  } finally {
    rmSync(target, { recursive: true, force: true, maxRetries: 3 });
  }
}

function assemble(target, patch, includeLocal) {
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error(`Assembly needs an empty directory: ${target}`);
  }
  const local = includeLocal
    ? (existsSync(privateDir) ? readdirSync(privateDir, { withFileTypes: true }) : [])
      .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".patch"))
      .map((entry) => join(privateDir, entry.name)).sort()
    : [];
  if (includeLocal && local.length === 0) throw new Error("No local release patches in .dartbin-local/patches/.");

  mkdirSync(target, { recursive: true });
  const tar = git(["archive", "--format=tar", resolveBase()]);
  execFileSync("tar", ["-xf", "-", "-C", target], { input: tar, maxBuffer });
  assertPublicPatch(patch);
  // Keep git apply anchored at this directory. Remove the temporary Git
  // metadata before Next traces the standalone app and copies .git/config.
  git(["init", "-q"], target);
  try {
    git(["apply", "--binary", "--whitespace=nowarn", "-"], target, patch);
    copyDependencyLock(target, addDartBinDependencies(target));
    for (const file of local) git(["apply", "--binary", "--whitespace=nowarn", file], target);
  } finally {
    rmSync(join(target, ".git"), { recursive: true, force: true, maxRetries: 3 });
  }
}

const [command = "check", ...args] = process.argv.slice(2);
const includeLocal = args.includes("--local");
const directory = args.find((arg) => !arg.startsWith("--"));

try {
  if (command === "export" && !includeLocal) {
    resolveBase();
    const workspace = realpathSync(resolve(directory ?? join(root, ".vendor", "pi-font-overlay")));
    const repoRoot = git(["rev-parse", "--show-toplevel"], workspace).toString().trim();
    if (realpathSync(repoRoot) !== workspace || workspace === realpathSync(root)) {
      throw new Error("Export requires a separate public overlay checkout rooted at the workspace directory.");
    }
    git(["merge-base", "--is-ancestor", pin.commit, "HEAD"], workspace);
    const patch = git([
      "diff", "--binary", "--abbrev=8", pin.commit, "HEAD",
      "--", ".", ":(exclude)package.json", ":(exclude)package-lock.json",
    ], workspace);
    assertPublicPatch(patch);
    writeFileSync(publicPatch, patch);
    console.log(`Exported ${relative(root, publicPatch)} from ${relative(root, workspace)}.`);
  } else if (command === "check") {
    const target = mkdtempSync(join(tmpdir(), "dartbin-layer-check-"));
    try {
      assemble(target, readFileSync(publicPatch), includeLocal);
      console.log(`Verified ${pin.tag} + public overlay${includeLocal ? " + local release patches" : ""}.`);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  } else if (command === "apply") {
    const target = resolve(directory ?? join(root, ".vendor", "build"));
    assemble(target, readFileSync(publicPatch), includeLocal);
    console.log(`Assembled ${relative(root, target)} from ${pin.tag}${includeLocal ? " with local release patches" : ""}.`);
  } else if (command === "lock" && !includeLocal) {
    regenerateDependencyLock();
  } else {
    throw new Error("Usage: dartbin-layer.mjs check [--local] | apply [target] [--local] | export [publicWorkspace] | lock");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
