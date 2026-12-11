import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildPayload, HEADER } from "./sign-update.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scriptPath = join(root, "scripts", "sign-update.mjs");

test("buildPayload produces exact deterministic canonical format matching Rust update_sign.rs", () => {
  const manifest = {
    version: "0.2.0",
    published_at: "2026-04-20T00:00:00Z",
    mandatory: false,
    min_supported_version: "0.1.0",
    notes: "Initial release",
    page: "https://dartbin.online/dartbin-pi/download/",
    platforms: {
      "windows-x86_64": [
        {
          kind: "msi",
          url: "https://dartbin.online/dartbin-pi/download/windows-x64.msi",
          size: 4000,
          sha256: "bbbb",
        },
        {
          kind: "nsis",
          url: "https://dartbin.online/dartbin-pi/download/windows-x64-setup.exe",
          size: 3000,
          sha256: "aaaa",
        },
      ],
      "darwin-aarch64": [
        {
          kind: "dmg",
          url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg",
          size: 5000,
          sha256: "cccc",
        },
      ],
    },
  };

  // Must match `canonical_payload` in src-tauri/src/update_sign.rs byte-for-byte.
  const expected = [
    HEADER,
    "0.2.0",
    "meta\thttps://dartbin.online/dartbin-pi/download/\tfalse\t0.1.0",
    "darwin-aarch64\tdmg\t5000\tcccc\thttps://dartbin.online/dartbin-pi/download/macos-arm64.dmg",
    "windows-x86_64\tmsi\t4000\tbbbb\thttps://dartbin.online/dartbin-pi/download/windows-x64.msi",
    "windows-x86_64\tnsis\t3000\taaaa\thttps://dartbin.online/dartbin-pi/download/windows-x64-setup.exe",
    "",
  ].join("\n");

  assert.equal(buildPayload(manifest), expected);
});

test("sign-update CLI genkey -> sign -> verify succeeds and rejects tampered manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "dartbin-sign-test-"));
  try {
    const keyPath = join(dir, "test-key.json");
    const manifestPath = join(dir, "version.json");

    execFileSync(process.execPath, [scriptPath, "genkey", "--key", keyPath], { stdio: "pipe" });
    const keyData = JSON.parse(readFileSync(keyPath, "utf8"));
    assert.equal(keyData.algorithm, "ed25519");
    assert.ok(typeof keyData.privateKey === "string" && keyData.privateKey.length > 20);
    const pubOut = execFileSync(process.execPath, [scriptPath, "pubkey", "--key", keyPath], { encoding: "utf8" }).trim();
    assert.equal(Buffer.from(pubOut, "base64").length, 44);

    const manifest = {
      version: "0.1.0",
      published_at: "2026-05-01T00:00:00Z",
      mandatory: false,
      min_supported_version: "0.1.0",
      notes: "Test build",
      page: "https://dartbin.online/dartbin-pi/download/",
      platforms: {
        "darwin-aarch64": [
          {
            kind: "dmg",
            url: "https://dartbin.online/dartbin-pi/download/macos-arm64.dmg",
            size: 12345,
            sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
          },
        ],
      },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    execFileSync(process.execPath, [scriptPath, "sign", manifestPath, "--key", keyPath], { stdio: "pipe" });
    const signed = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.ok(typeof signed.signature === "string" && signed.signature.length > 40);

    // Valid signature passes
    execFileSync(process.execPath, [scriptPath, "verify", manifestPath, "--key", keyPath], { stdio: "pipe" });

    // Tampered sha256 must fail verification
    const tampered = structuredClone(signed);
    tampered.platforms["darwin-aarch64"][0].sha256 = "f".repeat(64);
    writeFileSync(manifestPath, JSON.stringify(tampered, null, 2));

    assert.throws(() => {
      execFileSync(process.execPath, [scriptPath, "verify", manifestPath, "--key", keyPath], { stdio: "pipe" });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rust embedded UPDATE_MANIFEST_PUBKEY matches expected SPKI format", () => {
  const rs = readFileSync(join(root, "src-tauri", "src", "update_sign.rs"), "utf8");
  const match = rs.match(/pub const UPDATE_MANIFEST_PUBKEY: &str =\s*"([^"]+)";/);
  assert.ok(match, "UPDATE_MANIFEST_PUBKEY must be defined in src-tauri/src/update_sign.rs");
  const raw = Buffer.from(match[1], "base64");
  assert.equal(raw.length, 44, "Ed25519 SPKI DER public key must be 44 bytes");
});
