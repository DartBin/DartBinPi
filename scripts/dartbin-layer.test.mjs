import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, "scripts", "dartbin-ownership.json"), "utf8"));
const pin = JSON.parse(readFileSync(join(root, manifest.upstreamPin), "utf8"));
const patchDir = join(root, manifest.patchDir);
const filesDir = join(root, manifest.filesDir);
const assetsDir = join(root, manifest.assetsDir);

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

function parsePatchSections(text) {
  return text.split(/^diff --git /m).slice(1).map((section) => {
    const first = section.split(/\r?\n/, 1)[0];
    const match = first.match(/^a\/(.+) b\/(.+)$/);
    const path = match ? match[2] : first;
    const isNew = /^new file mode /m.test(section);
    const isDeleted = /^deleted file mode /m.test(section);
    const isBinary = /^GIT binary patch/m.test(section);
    const hunks = (section.match(/^@@ /gm) || []).length;
    return { path, isNew, isDeleted, isBinary, hunks, section };
  });
}

const patchNames = readdirSync(patchDir).filter((n) => n.endsWith(".patch") && !n.startsWith(".")).sort();
const allSections = patchNames.flatMap((patchName) =>
  parsePatchSections(readFileSync(join(patchDir, patchName), "utf8")).map((s) => ({ ...s, patchName })),
);

test("layer/patches contains only surgical text modifications to declared upstream files", () => {
  assert.ok(patchNames.length > 0, "expected subsystem patches in layer/patches");
  assert.equal(allSections.filter((s) => s.isNew).length, 0, "new files belong in layer/files/, not layer/patches/");
  assert.equal(allSections.filter((s) => s.isBinary).length, 0, "binary assets belong in layer/assets/, not layer/patches/");
  assert.equal(allSections.filter((s) => s.isDeleted).length, 0, "unexpected deletions in layer/patches/");

  const seen = new Set();
  const duplicates = [];
  for (const s of allSections) {
    if (seen.has(s.path)) duplicates.push(s.path);
    seen.add(s.path);
  }
  assert.deepEqual(duplicates, [], "an upstream file must belong to exactly one subsystem patch");

  const declaredText = manifest.upstreamFilesWeTouch.filter((e) => !e.assetOverride);
  const actualPaths = [...seen].sort();
  const declaredPaths = declaredText.map((e) => e.path).sort();
  assert.deepEqual(
    actualPaths.filter((p) => !declaredPaths.includes(p)),
    [],
    "upstream files modified without ownership declaration",
  );
  assert.deepEqual(
    declaredPaths.filter((p) => !actualPaths.includes(p)),
    [],
    "stale ownership entries no longer modified in layer/patches",
  );
  for (const s of allSections) {
    const entry = declaredText.find((e) => e.path === s.path);
    assert.equal(s.patchName, entry.patch, `${s.path} should live in ${entry.patch}, found ${s.patchName}`);
  }
});

test("modified upstream files and hunk counts stay within the declared ratchet budget", () => {
  const totalFiles = allSections.length + (manifest.assetOverrides?.length ?? 0);
  const totalHunks = allSections.reduce((sum, s) => sum + s.hunks, 0);
  assert.ok(
    totalFiles <= manifest.maxUpstreamFiles,
    `modified upstream files grew: ${totalFiles} > ${manifest.maxUpstreamFiles}`,
  );
  assert.ok(
    allSections.length <= manifest.maxUpstreamTextFiles,
    `modified upstream text files grew: ${allSections.length} > ${manifest.maxUpstreamTextFiles}`,
  );
  assert.ok(
    totalHunks <= manifest.maxUpstreamHunks,
    `total upstream hunks grew: ${totalHunks} > ${manifest.maxUpstreamHunks}`,
  );
});

test("layer/files has no upstream collisions, no forbidden local references, and no duplicate tooling", () => {
  const files = listFiles(filesDir);
  assert.ok(files.length > 100, "expected DartBin source files in layer/files");
  for (const rel of files) {
    assert.ok(!manifest.forbiddenInPublicPatch.includes(rel), `layer/files must not duplicate tool/pin file: ${rel}`);
    assert.ok(!manifest.upstreamOwnedNeverEdit.includes(rel), `layer/files must not shadow upstream file: ${rel}`);
  }
  const assets = listFiles(assetsDir);
  assert.ok(assets.length > 0, "expected binary assets in layer/assets");

  let upstreamFiles;
  try {
    upstreamFiles = new Set(
      execFileSync("git", ["ls-tree", "-r", "--name-only", pin.commit], { cwd: root, encoding: "utf8" })
        .split(/\r?\n/)
        .filter(Boolean),
    );
  } catch {
    return;
  }
  const fileCollisions = files.filter((rel) => upstreamFiles.has(rel));
  assert.deepEqual(fileCollisions, [], "layer/files entries collide with upstream base files");

  const allowedOverrides = new Set(manifest.assetOverrides ?? []);
  const unexpectedAssetOverrides = assets.filter((rel) => upstreamFiles.has(rel) && !allowedOverrides.has(rel));
  assert.deepEqual(unexpectedAssetOverrides, [], "undeclared layer/assets override of upstream file");
});

test("upstream-owned dictionaries, docs, and duplicate tooling files stay out of public patches", () => {
  const touched = new Set(allSections.map((s) => s.path));
  for (const forbidden of manifest.upstreamOwnedNeverEdit) {
    assert.ok(!touched.has(forbidden), `public patch must not edit upstream-owned file: ${forbidden}`);
  }
  for (const dup of manifest.forbiddenInPublicPatch) {
    assert.ok(!touched.has(dup), `public patch must not carry stale duplicate tool/pin file: ${dup}`);
  }
});

test("local release patches modify zero upstream files", () => {
  const localDir = join(root, ".dartbin-local", "patches");
  if (!existsSync(localDir)) return;
  const patches = readdirSync(localDir).filter((name) => name.endsWith(".patch") && !name.startsWith("."));
  const violations = [];
  for (const name of patches) {
    const localSections = parsePatchSections(readFileSync(join(localDir, name), "utf8"));
    for (const s of localSections) {
      if (s.isNew) continue;
      const allowed = manifest.localAllowedModifyPrefixes.some((prefix) => s.path.startsWith(prefix));
      if (!allowed) violations.push(`${name}: ${s.path}`);
    }
  }
  assert.deepEqual(violations, [], "local patches must use public DartBin slots instead of editing upstream files");
});

test("lib/request-security.ts uses explicit .ts extensions for direct Node imports", () => {
  const reqSec = allSections.find((s) => s.path === "lib/request-security.ts");
  assert.ok(reqSec, "expected lib/request-security.ts in public patches");
  const addedImports = reqSec.section
    .split(/\r?\n/)
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .join("\n");
  const badRelative = [...addedImports.matchAll(/from\s+["'](\.[^"']+)["']/g)]
    .map((m) => m[1])
    .filter((spec) => !/\.(?:ts|tsx|mjs|js|cjs|json)$/.test(spec));
  assert.deepEqual(badRelative, [], "relative imports added to lib/request-security.ts must include explicit .ts extension");
});

test("layer/npm/package-lock.json satisfies upstream overrides without nested version drift", () => {
  let pkgJson;
  try {
    pkgJson = JSON.parse(execFileSync("git", ["show", `${pin.commit}:package.json`], { cwd: root, encoding: "utf8" }));
  } catch {
    return;
  }
  const lock = JSON.parse(readFileSync(join(root, "layer", "npm", "package-lock.json"), "utf8"));
  for (const [overrideKey, spec] of Object.entries(pkgJson.overrides ?? {})) {
    if (typeof spec !== "string" || !spec.startsWith("$")) continue;
    const topVersion = lock.packages?.[`node_modules/${overrideKey}`]?.version;
    assert.ok(topVersion, `lockfile missing overridden package ${overrideKey}`);
    const suffix = `/node_modules/${overrideKey}`;
    for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
      if (pkgPath.endsWith(suffix) && meta?.version) {
        assert.equal(meta.version, topVersion, `nested ${pkgPath} (${meta.version}) disagrees with override ${overrideKey}@${topVersion}`);
      }
    }
  }
});
