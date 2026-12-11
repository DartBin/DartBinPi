#!/usr/bin/env node
/**
 * DartBin Pi 更新清单签名工具（ed25519）。
 *
 * 与 src-tauri/src/update_sign.rs 使用**同一套规范文本**，
 * 两边任何一处改动都必须同步改另一处，否则客户端会一律验签失败。
 *
 * 用法：
 *   node scripts/sign-update.mjs genkey [--key <私钥路径>]
 *       生成密钥对。私钥默认写入 update-signing.key.json（已 gitignore），
 *       公钥打印到终端 —— 把它填入 src-tauri/src/update_sign.rs 的 UPDATE_MANIFEST_PUBKEY。
 *
 *   node scripts/sign-update.mjs sign <version.json> [--key <私钥路径>]
 *       读清单 → 生成 signature / signature_algorithm → 原地写回（UTF-8 无 BOM）。
 *
 *   node scripts/sign-update.mjs verify <version.json> [--key <私钥路径>]
 *       校验清单签名是否与私钥对应的公钥匹配。
 *
 *   node scripts/sign-update.mjs pubkey [--key <私钥路径>]
 *       打印私钥对应的公钥（base64 SPKI DER）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HEADER = "dartbin-pi-update-manifest-v1";
const DEFAULT_KEY = path.join("update-signing.key.json");

function die(msg) {
  console.error(`[sign-update] ${msg}`);
  process.exit(1);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--key" || a === "-k") {
      args.key = argv[++i];
    } else if (a === "--help" || a === "-h") {
      args.help = true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

function loadKeyObject(keyPath) {
  if (!fs.existsSync(keyPath)) {
    die(
      `找不到签名私钥：${keyPath}\n  先跑 \`node scripts/sign-update.mjs genkey\`，或用 --key 指定路径`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  } catch (e) {
    die(`私钥文件不是合法 JSON：${e.message}`);
  }
  const der = Buffer.from(parsed.privateKey, "base64");
  let privateKey;
  let publicKey;
  try {
    privateKey = crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    publicKey = crypto.createPublicKey(privateKey);
  } catch (e) {
    die(`私钥解析失败：${e.message}`);
  }
  return { privateKey, publicKey, parsed };
}

function pubkeyB64(publicKey) {
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

/** 与 Rust 侧 update_sign::canonical_payload 逐字节一致。 */
export function buildPayload(manifest) {
  const version = String(manifest.version ?? "").trim().replace(/^[vV]+/, "");
  const page = String(manifest.page ?? "").trim();
  const mandatory = String(Boolean(manifest.mandatory));
  const minSupported = String(manifest.min_supported_version ?? "").trim();
  const platforms = manifest.platforms ?? {};

  const lines = [];
  for (const [platform, list] of Object.entries(platforms)) {
    if (!Array.isArray(list)) continue;
    for (const pkg of list) {
      lines.push([
        platform,
        String(pkg.kind ?? ""),
        String(pkg.size ?? 0),
        String(pkg.sha256 ?? "").trim().toLowerCase(),
        String(pkg.url ?? "").trim(),
      ]);
    }
  }
  lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));

  let out = `${HEADER}\n${version}\nmeta\t${page}\t${mandatory}\t${minSupported}\n`;
  for (const l of lines) out += `${l.join("\t")}\n`;
  return out;
}

function readManifest(file) {
  if (!fs.existsSync(file)) die(`找不到清单文件：${file}`);
  try {
    const raw = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch (e) {
    die(`清单不是合法 JSON：${e.message}`);
  }
}

function writeManifest(file, manifest) {
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

function cmdGenkey(args) {
  const out = args.key ?? DEFAULT_KEY;
  if (fs.existsSync(out)) {
    die(`私钥文件已存在：${out}\n  确认要轮换请先自行备份并删除旧文件（旧签名将全部失效）`);
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const pair = crypto.generateKeyPairSync("ed25519");
  const record = {
    algorithm: "ed25519",
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    created_at: new Date().toISOString(),
    note: "DartBin Pi 更新清单签名私钥。请离线备份；此文件位于 local/ 已 gitignore，切勿提交。",
  };
  fs.writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  console.log(`已生成密钥对：${out}`);
  console.log(`\n把下面这行公钥填进 src-tauri/src/update_sign.rs 的 UPDATE_MANIFEST_PUBKEY：\n`);
  console.log(pubkeyB64(pair.publicKey));
}

function cmdSign(args) {
  const file = args._[0];
  if (!file) die("用法：sign <version.json> [--key <私钥文件>]");
  const keyPath = args.key ?? DEFAULT_KEY;
  const { privateKey, publicKey } = loadKeyObject(keyPath);

  const manifest = readManifest(file);
  const payload = buildPayload(manifest);
  const sig = crypto.sign(null, Buffer.from(payload, "utf8"), privateKey);

  manifest.signature_algorithm = "ed25519";
  manifest.signature = sig.toString("base64");
  writeManifest(file, manifest);

  console.log(`已签名：${file}`);
  console.log(`  version = ${manifest.version}`);
  console.log(`  pubkey  = ${pubkeyB64(publicKey)}`);
  console.log(`  payload = ${payload.split("\n").length - 1} 行`);
}

function cmdVerify(args) {
  const file = args._[0];
  if (!file) die("用法：verify <version.json> [--key <私钥文件>]");
  const keyPath = args.key ?? DEFAULT_KEY;
  const { publicKey } = loadKeyObject(keyPath);

  const manifest = readManifest(file);
  if (!manifest.signature) die(`清单没有 signature 字段：${file}`);
  const payload = buildPayload(manifest);
  const ok = crypto.verify(
    null,
    Buffer.from(payload, "utf8"),
    publicKey,
    Buffer.from(manifest.signature, "base64"),
  );
  if (!ok) die(`验签失败：${file} 的内容与签名不匹配`);
  console.log(`验签通过：${file}（version=${manifest.version}）`);
}

function cmdPubkey(args) {
  const { publicKey } = loadKeyObject(args.key ?? DEFAULT_KEY);
  console.log(pubkeyB64(publicKey));
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._.shift();

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (!isMain) {
  // Imported as a library (e.g., cross-language contract tests)
} else if (args.help || !cmd) {
  console.log(
    fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*|^ \* ?/gm, ""),
  );
  process.exit(0);
} else {
  switch (cmd) {
    case "genkey":
      cmdGenkey(args);
      break;
    case "sign":
      cmdSign(args);
      break;
    case "verify":
      cmdVerify(args);
      break;
    case "pubkey":
      cmdPubkey(args);
      break;
    default:
      die(`未知子命令：${cmd}（可用：genkey / sign / verify / pubkey）`);
  }
}
