import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const readText = async (...args) => (await readFile(...args)).replace(/\r\n/g, "\n");

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("GitHub has no workflow files while builds are local", async () => {
  const workflowDir = join(root, ".github", "workflows");
  const entries = await readdir(workflowDir).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  assert.deepEqual(entries.filter((name) => /\.ya?ml$/i.test(name)), []);
});

test("npm test covers every test directory, recursively", async () => {
  // Upstream ships components/*.test.mjs covering fork-modified files, and the
  // sync gate once ran only lib/ and scripts/, silently skipping them nightly.
  // The globs must recurse too: a flat components/*.test.mjs skips the
  // fork-owned tests under components/desktop/.
  const pkg = JSON.parse(await readText(join(root, "package.json"), "utf8"));
  assert.doesNotMatch(pkg.scripts.test, /'[^']*\.test\.mjs'/, "Windows cmd passes single quotes literally, silently running zero tests");
  for (const dir of ["app", "lib", "scripts", "components", "hooks", "relay", "relay-shell"]) {
    assert.match(
      pkg.scripts.test,
      new RegExp(`${dir}/\\*\\*/\\*\\.test\\.mjs`),
      `npm test must recurse into ${dir}/`,
    );
  }
});

test("no test file is left out of npm test", async () => {
  // Catches a test added in a directory the globs do not cover.
  const { execFileSync } = await import("node:child_process");
  const tracked = execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

  const covered = tracked.filter((file) => /^(app|lib|scripts|components|hooks|relay|relay-shell|public)\//.test(file));
  assert.deepEqual(
    tracked.filter((file) => !covered.includes(file)),
    [],
    "a .test.mjs file lives outside app/, lib/, scripts/, components/, hooks/, relay/, relay-shell/ and public/ — extend npm test",
  );
});

test("nothing reintroduces a literal homedir() into an fs call", async () => {
  // This is what broke the Windows build for every release: @vercel/nft folds
  // homedir() at build time and globs the whole user profile, which dies on the
  // profile's junction loops. lib/user-home.ts exists to keep it dynamic.
  const guarded = [
    "lib/file-access.ts",
    "lib/directory-browser.ts",
    "lib/skill-lock.ts",
    "app/api/cwd/validate/route.ts",
    "lib/default-cwd.ts",
    "lib/enabled-models-runtime.ts",
    "lib/linked-directory.ts",
    "app/api/skills/route.ts",
    "lib/chat-workspace-policy.ts",
    "lib/chat-file-access.ts",
  ];

  for (const file of guarded) {
    const source = await readText(join(root, file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(
      code,
      /\bhomedir\s*\(/,
      `${file} calls homedir() directly — use userHome() from lib/user-home.ts instead`,
    );
    assert.match(code, /userHome\s*\(/, `${file} should resolve the home directory via userHome()`);
  }
});

test("desktop staging ships node-pty native prebuilds with executable helpers", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // The host-matching prebuild is staged, with its helper executable on macOS.
  assert.match(prepareSource, /node_modules", "node-pty"\)/);
  assert.match(prepareSource, /const targetArch = process\.env\.DARTBIN_TARGET_ARCH \|\| process\.arch;/);
  assert.match(prepareSource, /const keep = `\$\{process\.platform\}-\$\{targetArch\}`/);
  assert.match(prepareSource, /chmod\(join\(prebuildsDestination, keep, "spawn-helper"\), 0o755\)/);
});

test("desktop staging ships the Amazon Bedrock SDK the file tracer cannot see", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // bedrock-converse-stream.lazy.js imports through a variable specifier on
  // purpose, so Next never traces @aws-sdk/client-bedrock-runtime into the
  // standalone server. Packaging must stage that closure itself.
  assert.match(prepareSource, /bedrock-converse-stream\.js/);
  assert.match(prepareSource, /stageResolvedClosure\(/);
  assert.match(prepareSource, /@aws-sdk\/client-bedrock-runtime/);
  assert.match(prepareSource, /@smithy\/node-http-handler/);
  assert.match(prepareSource, /http-proxy-agent/);
  assert.match(prepareSource, /https-proxy-agent/);
});

test("the Tauri crates stay on the npm packages' major/minor", async () => {
  // `tauri build` aborts six minutes into every platform of a signed release
  // with "Found version mismatched Tauri packages" when a `tauri-plugin-*`
  // crate and its `@tauri-apps/plugin-*` npm package (or `tauri` and
  // `@tauri-apps/api`) sit on different major/minor releases. v0.4.7 died
  // exactly this way: the component sync ran a plain `npm install`, which
  // re-resolved the caret ranges to plugin-updater 2.12.0 / plugin-notification
  // 2.4.0 while Cargo.lock kept 2.10.1 / 2.3.3. Both halves are committed
  // files, so the comparison the CLI performs belongs in this suite rather than
  // on three runners.
  const cargoLock = await readText(join(root, "src-tauri", "Cargo.lock"), "utf8");
  const npmLock = JSON.parse(await readText(join(root, "package-lock.json"), "utf8"));
  const release = (version) => version.split(".").slice(0, 2).join(".");

  const crateVersions = new Map();
  for (const [, name, version] of cargoLock.matchAll(
    /\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g,
  )) {
    crateVersions.set(name, version);
  }

  const npmVersions = new Map();
  for (const [path, entry] of Object.entries(npmLock.packages)) {
    const name = path.match(/(?:^|\/)node_modules\/(@tauri-apps\/[^/]+)$/)?.[1];
    if (!name) continue;
    npmVersions.set(name, [...(npmVersions.get(name) ?? []), entry.version]);
  }

  // Same pairing and the same skip rule as the CLI: a crate without an npm twin
  // (tauri-plugin-fs here) is not compared, only what both sides install.
  const pairs = [["tauri", "@tauri-apps/api"]];
  for (const crate of crateVersions.keys()) {
    if (crate.startsWith("tauri-plugin-")) {
      pairs.push([crate, `@tauri-apps/plugin-${crate.slice("tauri-plugin-".length)}`]);
    }
  }

  const mismatched = [];
  for (const [crate, npm] of pairs) {
    const crateVersion = crateVersions.get(crate);
    if (!crateVersion || !npmVersions.has(npm)) continue;
    for (const npmVersion of npmVersions.get(npm)) {
      if (release(crateVersion) !== release(npmVersion)) {
        mismatched.push(`${crate} (v${crateVersion}) : ${npm} (v${npmVersion})`);
      }
    }
  }

  assert.deepEqual(
    mismatched,
    [],
    "align them in src-tauri/Cargo.lock (cargo update -p <crate> --precise <version>)",
  );
});
