#!/usr/bin/env node
// Assemble the pinned pi-web source with the split public overlay
// (layer/assets, layer/files, layer/patches/*.patch) and, on request, local
// release patches. Only the public overlay can be exported.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pin = JSON.parse(readFileSync(join(root, "vendor", "pi-web.pin"), "utf8"));
const ownership = JSON.parse(readFileSync(join(root, "scripts", "dartbin-ownership.json"), "utf8"));
const baseRef = `refs/dartbin/pi-web/${pin.tag}`;
const patchDir = join(root, "layer", "patches");
const filesDir = join(root, "layer", "files");
const assetsDir = join(root, "layer", "assets");
const dependencyDir = join(root, "layer", "npm");
const dependencyLock = join(dependencyDir, "package-lock.json");
const privateDir = join(root, ".dartbin-local", "patches");
const maxBuffer = 512 * 1024 * 1024;
const FORBIDDEN_LOCAL_RE = /\.dartbin-local\//;
const ALLOWED_ASSET_OVERRIDES = new Set(ownership.assetOverrides ?? []);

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

function isIgnoredOsMetadataFile(name) {
  return name === ".DS_Store" || name.startsWith("._") || name === "Thumbs.db" || name === "desktop.ini";
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function listFilesRecursive(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isIgnoredOsMetadataFile(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) results.push(relative(base, full).replace(/\\/g, "/"));
  }
  return results.sort(compareCodeUnits);
}

function listPublicPatches() {
  return readdirSync(patchDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".patch"))
    .map((entry) => entry.name)
    .sort();
}

function assertPublicPatch(name, patch) {
  const source = patch.toString();
  const patchRe = new RegExp(`^(?:\\+[^+]|diff --git ).*${FORBIDDEN_LOCAL_RE.source}`, "m");
  if (patchRe.test(source)) {
    throw new Error(`Public patch ${name} contains local bridge code. Export from a public-only workspace.`);
  }
  if (/^diff --git a\/package(?:-lock)?\.json /m.test(source)) {
    throw new Error(`Keep npm dependency changes in layer/npm (${name}).`);
  }
  if (/^new file mode /m.test(source)) {
    throw new Error(`Put new DartBin text files in layer/files/ instead of ${name}.`);
  }
  if (/^GIT binary patch/m.test(source)) {
    throw new Error(`Put binary files in layer/assets/ instead of ${name}.`);
  }
}

function assertPublicFile(rel, content) {
  if (FORBIDDEN_LOCAL_RE.test(rel)) {
    throw new Error(`Public overlay file path contains local bridge name: ${rel}`);
  }
  if (content && FORBIDDEN_LOCAL_RE.test(content.toString("utf8"))) {
    throw new Error(`Public overlay file contains local bridge reference: ${rel}`);
  }
}

function addDartBinDependencies(target) {
  const packagePath = join(target, "package.json");
  const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
  manifest.dependencies = {
    ...manifest.dependencies,
    ...JSON.parse(readFileSync(join(dependencyDir, "dependencies.json"), "utf8")),
  };
  writeFileSync(packagePath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function copyDependencyLock(target, manifest) {
  const lock = JSON.parse(readFileSync(dependencyLock, "utf8"));
  const entry = lock.packages?.[""];
  const matchingFields = [
    "name",
    "version",
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ];
  if (!entry || !matchingFields.every((field) => isDeepStrictEqual(manifest[field], entry[field]))) {
    throw new Error("The DartBin lockfile is out of date. Run node scripts/dartbin-layer.mjs lock.");
  }
  // npm lockfileVersion 3 omits `overrides` from packages[""], so verify each
  // top-level `$pkg` override resolves to a single version across the lockfile.
  for (const [overrideKey, spec] of Object.entries(manifest.overrides ?? {})) {
    if (typeof spec !== "string" || !spec.startsWith("$")) continue;
    const topVersion = lock.packages?.[`node_modules/${overrideKey}`]?.version;
    if (!topVersion) {
      throw new Error(`The DartBin lockfile is missing overridden package "${overrideKey}". Run node scripts/dartbin-layer.mjs lock.`);
    }
    const suffix = `/node_modules/${overrideKey}`;
    for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
      if (pkgPath.endsWith(suffix) && meta?.version && meta.version !== topVersion) {
        throw new Error(`The DartBin lockfile has a conflicting nested "${overrideKey}" (${meta.version} vs ${topVersion}). Run node scripts/dartbin-layer.mjs lock.`);
      }
    }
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

function assemble(target, includeLocal) {
  if (existsSync(target) && readdirSync(target).length > 0) {
    throw new Error(`Assembly needs an empty directory: ${target}`);
  }
  const local = includeLocal
    ? (existsSync(privateDir) ? readdirSync(privateDir, { withFileTypes: true }) : [])
      .filter((entry) => entry.isFile() && !entry.name.startsWith(".") && entry.name.endsWith(".patch"))
      .map((entry) => join(privateDir, entry.name)).sort()
    : [];
  if (includeLocal && local.length === 0) throw new Error("No local release patches in .dartbin-local/patches/.");

  const publicPatches = listPublicPatches();
  if (publicPatches.length === 0) throw new Error("No public patches found in layer/patches/.");

  mkdirSync(target, { recursive: true });
  const tar = git(["archive", "--format=tar", resolveBase()]);
  execFileSync("tar", ["-xf", "-", "-C", target], { input: tar, maxBuffer });

  // Copy binary assets (only declared overrides may replace upstream files).
  for (const rel of listFilesRecursive(assetsDir)) {
    assertPublicFile(rel, null);
    const dest = join(target, rel);
    if (existsSync(dest) && !ALLOWED_ASSET_OVERRIDES.has(rel)) {
      throw new Error(`layer/assets/${rel} collides with an upstream file not listed in assetOverrides.`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(assetsDir, rel), dest);
  }

  // Copy new DartBin source files (fail closed on any upstream collision).
  for (const rel of listFilesRecursive(filesDir)) {
    const src = join(filesDir, rel);
    const content = readFileSync(src);
    assertPublicFile(rel, content);
    const dest = join(target, rel);
    if (existsSync(dest)) {
      throw new Error(`layer/files/${rel} collides with an existing upstream file in ${pin.tag}.`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }

  // Keep git apply anchored at this directory. Remove the temporary Git
  // metadata before Next traces the standalone app and copies .git/config.
  git(["init", "-q"], target);
  try {
    for (const name of publicPatches) {
      const patch = readFileSync(join(patchDir, name));
      assertPublicPatch(name, patch);
      git(["apply", "--binary", "--whitespace=nowarn", "-"], target, patch);
    }
    copyDependencyLock(target, addDartBinDependencies(target));
    for (const file of local) git(["apply", "--binary", "--whitespace=nowarn", file], target);
  } finally {
    rmSync(join(target, ".git"), { recursive: true, force: true, maxRetries: 3 });
  }
}

function exportSplit(workspace) {
  resolveBase();
  git(["merge-base", "--is-ancestor", pin.commit, "HEAD"], workspace);
  const fullPatch = git([
    "diff", "--binary", "--abbrev=8", pin.commit, "HEAD",
    "--", ".", ":(exclude)package.json", ":(exclude)package-lock.json",
  ], workspace).toString("utf8");

  const sections = fullPatch.split(/^diff --git /m).slice(1);
  const patchByPath = new Map(
    (ownership.upstreamFilesWeTouch ?? [])
      .filter((entry) => entry.patch)
      .map((entry) => [entry.path, entry.patch]),
  );

  const stageAssets = mkdtempSync(join(tmpdir(), "dartbin-export-assets-"));
  const stageFiles = mkdtempSync(join(tmpdir(), "dartbin-export-files-"));
  const grouped = new Map();
  try {
    for (const rawSection of sections) {
      const first = rawSection.split(/\r?\n/, 1)[0];
      const m = first.match(/^a\/(.+) b\/(.+)$/);
      if (!m) throw new Error(`Bad diff header: ${first}`);
      const rel = m[2];
      const isNew = /^new file mode /m.test(rawSection);
      const isDeleted = /^deleted file mode /m.test(rawSection);
      const isBin = /^GIT binary patch/m.test(rawSection);
      if (isDeleted) throw new Error(`Unexpected upstream deletion in public overlay: ${rel}`);
      if (isBin) {
        assertPublicFile(rel, null);
        if (!isNew && !ALLOWED_ASSET_OVERRIDES.has(rel)) {
          throw new Error(`Binary override ${rel} is not listed in scripts/dartbin-ownership.json assetOverrides.`);
        }
        const dest = join(stageAssets, rel);
        mkdirSync(dirname(dest), { recursive: true });
        cpSync(join(workspace, rel), dest);
      } else if (isNew) {
        const content = readFileSync(join(workspace, rel));
        assertPublicFile(rel, content);
        const dest = join(stageFiles, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content);
      } else {
        const patchName = patchByPath.get(rel);
        if (!patchName) {
          throw new Error(`Modified upstream file ${rel} has no assigned patch in scripts/dartbin-ownership.json.`);
        }
        const entry = grouped.get(patchName) ?? [];
        const section = `diff --git ${rawSection}`;
        entry.push({ path: rel, section: section.endsWith("\n") ? section : `${section}\n` });
        grouped.set(patchName, entry);
      }
    }

    for (const [name, entries] of grouped.entries()) {
      const content = Buffer.from(entries.sort((a, b) => compareCodeUnits(a.path, b.path)).map((e) => e.section).join(""), "utf8");
      assertPublicPatch(name, content);
      grouped.set(name, content);
    }

    rmSync(assetsDir, { recursive: true, force: true });
    rmSync(filesDir, { recursive: true, force: true });
    rmSync(patchDir, { recursive: true, force: true });
    mkdirSync(assetsDir, { recursive: true });
    mkdirSync(filesDir, { recursive: true });
    mkdirSync(patchDir, { recursive: true });
    for (const rel of listFilesRecursive(stageAssets)) {
      const dest = join(assetsDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(stageAssets, rel), dest);
    }
    for (const rel of listFilesRecursive(stageFiles)) {
      const dest = join(filesDir, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(stageFiles, rel), dest);
    }
    for (const [name, content] of [...grouped.entries()].sort((a, b) => compareCodeUnits(a[0], b[0]))) {
      writeFileSync(join(patchDir, name), content);
    }
    console.log(
      `Exported ${listFilesRecursive(assetsDir).length} assets, ${listFilesRecursive(filesDir).length} files, and ${grouped.size} subsystem patches from ${relative(root, workspace)}.`,
    );
  } finally {
    rmSync(stageAssets, { recursive: true, force: true, maxRetries: 3 });
    rmSync(stageFiles, { recursive: true, force: true, maxRetries: 3 });
  }
}

const [command = "check", ...args] = process.argv.slice(2);
const includeLocal = args.includes("--local");
const directory = args.find((arg) => !arg.startsWith("--"));

try {
  if (command === "export" && !includeLocal) {
    const workspace = realpathSync(resolve(directory ?? join(root, ".vendor", "pi-font-overlay")));
    const repoRoot = git(["rev-parse", "--show-toplevel"], workspace).toString().trim();
    if (realpathSync(repoRoot) !== workspace || workspace === realpathSync(root) || !statSync(workspace).isDirectory()) {
      throw new Error("Export requires a separate public overlay checkout rooted at the workspace directory.");
    }
    exportSplit(workspace);
  } else if (command === "check") {
    const target = mkdtempSync(join(tmpdir(), "dartbin-layer-check-"));
    try {
      assemble(target, includeLocal);
      console.log(`Verified ${pin.tag} + public overlay${includeLocal ? " + local release patches" : ""}.`);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  } else if (command === "apply") {
    const target = resolve(directory ?? join(root, ".vendor", "build"));
    assemble(target, includeLocal);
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
