#!/usr/bin/env node
// Check upstream Pi core and pi-web releases against vendor/*.pin and optionally
// dry-run every subsystem patch in layer/patches/ against a target pi-web tag.
//
// Usage:
//   node scripts/check-upstream-updates.mjs
//   node scripts/check-upstream-updates.mjs --dry-run-apply
//   node scripts/check-upstream-updates.mjs --dry-run-apply --pi-web-tag v0.23.0
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export function parseSemver(value) {
  const cleaned = String(value ?? "").trim().replace(/^v/, "");
  const m = cleaned.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function isIgnoredOsMetadataFile(name) {
  return name === ".DS_Store" || name.startsWith("._") || name === "Thumbs.db" || name === "desktop.ini";
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (isIgnoredOsMetadataFile(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else if (entry.isFile()) out.push(relative(base, full).replace(/\\/g, "/"));
  }
  return out.sort();
}

export function evaluatePatchQueue(repoRoot, targetRef, { allowOverrides = [] } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "dartbin-upstream-dryrun-"));
  const git = (args, cwd = repoRoot, input) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd, input, maxBuffer: 256 * 1024 * 1024 });
  try {
    const upstreamSet = new Set(
      git(["ls-tree", "-r", "--name-only", targetRef]).toString("utf8").split(/\r?\n/).filter(Boolean),
    );
    const fileCollisions = listFiles(join(repoRoot, "layer", "files")).filter((rel) => upstreamSet.has(rel));
    const overrideSet = new Set(allowOverrides);
    const assetCollisions = listFiles(join(repoRoot, "layer", "assets"))
      .filter((rel) => upstreamSet.has(rel) && !overrideSet.has(rel));

    const tar = git(["archive", "--format=tar", targetRef]);
    execFileSync("tar", ["-xf", "-", "-C", tmp], { input: tar, maxBuffer: 256 * 1024 * 1024 });
    git(["init", "-q"], tmp);

    const patchDir = join(repoRoot, "layer", "patches");
    const patches = readdirSync(patchDir).filter((n) => n.endsWith(".patch") && !n.startsWith(".")).sort();
    const results = [];
    let indexed = false;
    for (const name of patches) {
      const patch = readFileSync(join(patchDir, name));
      try {
        git(["apply", "--check", "--whitespace=nowarn", "-"], tmp, patch);
        results.push({ name, ok: true, mode: "clean" });
      } catch (cleanErr) {
        try {
          if (!indexed) {
            git(["add", "-A"], tmp);
            indexed = true;
          }
          git(["apply", "--check", "--3way", "--whitespace=nowarn", "-"], tmp, patch);
          results.push({ name, ok: true, mode: "3way" });
        } catch {
          const detail = String(cleanErr?.stderr ?? cleanErr?.message ?? "").trim().split(/\r?\n/).slice(0, 6).join(" | ");
          results.push({ name, ok: false, mode: "conflict", detail });
        }
      }
    }
    return {
      targetRef,
      fileCollisions,
      assetCollisions,
      patches: results,
      clean: fileCollisions.length === 0 && assetCollisions.length === 0 && results.every((r) => r.ok),
    };
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function fetchLatestNpmVersion(pkgName) {
  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`npm HTTP ${res.status} for ${pkgName}`);
  const data = await res.json();
  return data.version;
}

async function fetchLatestGitHubTag(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`GitHub HTTP ${res.status} for ${repo}`);
  const data = await res.json();
  return data.tag_name;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run-apply");
  const tagFlag = args.indexOf("--pi-web-tag");
  const explicitTag = tagFlag >= 0 ? args[tagFlag + 1] : null;

  const piPin = JSON.parse(readFileSync(join(root, "vendor", "pi.pin"), "utf8"));
  const webPin = JSON.parse(readFileSync(join(root, "vendor", "pi-web.pin"), "utf8"));
  const ownership = JSON.parse(readFileSync(join(root, "scripts", "dartbin-ownership.json"), "utf8"));

  const [latestPi, latestWebTag] = await Promise.all([
    explicitTag ? Promise.resolve(null) : fetchLatestNpmVersion("@earendil-works/pi-coding-agent").catch((e) => `ERR:${e.message}`),
    explicitTag ? Promise.resolve(explicitTag) : fetchLatestGitHubTag(webPin.repository).catch((e) => `ERR:${e.message}`),
  ]);

  const piNeedsUpdate = typeof latestPi === "string" && !latestPi.startsWith("ERR:") && (compareSemver(latestPi, piPin.version) ?? 0) > 0;
  const webNeedsUpdate = typeof latestWebTag === "string" && !latestWebTag.startsWith("ERR:") && (compareSemver(latestWebTag, webPin.version) ?? 0) > 0;

  console.log(`pi core: pinned=${piPin.version}, latest=${latestPi ?? "skipped"}${piNeedsUpdate ? " [UPDATE]" : ""}`);
  console.log(`pi-web:  pinned=${webPin.tag}, latest=${latestWebTag}${webNeedsUpdate ? " [UPDATE]" : ""}`);

  if (dryRun && typeof latestWebTag === "string" && !latestWebTag.startsWith("ERR:")) {
    const ref = `refs/dartbin/pi-web/${latestWebTag}`;
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root });
    } catch {
      execFileSync("git", ["fetch", "--no-tags", `https://github.com/${webPin.repository}.git`, `refs/tags/${latestWebTag}:${ref}`], {
        cwd: root, stdio: "inherit",
      });
    }
    const report = evaluatePatchQueue(root, ref, { allowOverrides: ownership.assetOverrides ?? [] });
    console.log(`\nDry-run apply against ${latestWebTag}: ${report.clean ? "CLEAN (0 conflicts)" : "CONFLICTS DETECTED"}`);
    if (report.fileCollisions.length > 0) console.log(`  layer/files collisions: ${report.fileCollisions.join(", ")}`);
    if (report.assetCollisions.length > 0) console.log(`  layer/assets collisions: ${report.assetCollisions.join(", ")}`);
    for (const p of report.patches) {
      console.log(`  ${p.ok ? "OK  " : "FAIL"} ${p.name.padEnd(28)} (${p.mode})${p.detail ? ` :: ${p.detail}` : ""}`);
    }
    if (!report.clean) process.exitCode = 1;
  }
}

if (process.argv[1] && resolvePathMatch(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

function resolvePathMatch(a, b) {
  const norm = (s) => resolve(s).replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}
