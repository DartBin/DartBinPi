// Extract FORK_MESSAGE_PATCHES.set from lib/i18n/locale-plugins.ts into JSON.
// One-off helper for the layered migration; reads UTF-8, writes UTF-8.
import fs from "node:fs";

const text = fs.readFileSync("lib/i18n/locale-plugins.ts", "utf8");
const start = text.indexOf("const FORK_MESSAGE_PATCHES");
if (start < 0) throw new Error("FORK_MESSAGE_PATCHES not found");

function matchBrace(from) {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error("unbalanced braces");
}

const out = {};
const localeRe = /"([a-zA-Z-]+)":\s*\{\s*"set":\s*\{/g;
localeRe.lastIndex = start;
let m;
while ((m = localeRe.exec(text)) !== null) {
  const bodyStart = localeRe.lastIndex - 1;
  const bodyEnd = matchBrace(bodyStart);
  const body = text.slice(bodyStart, bodyEnd + 1);
  const pairRe = /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  const messages = {};
  let p;
  while ((p = pairRe.exec(body)) !== null) {
    messages[JSON.parse(`"${p[1]}"`)] = JSON.parse(`"${p[2]}"`);
  }
  out[m[1]] = messages;
  localeRe.lastIndex = bodyEnd;
}

fs.mkdirSync(".vendor", { recursive: true });
fs.writeFileSync(".vendor/locale-fork.json", JSON.stringify(out, null, 2));
console.log("locales:", Object.keys(out).map((k) => `${k}(${Object.keys(out[k]).length})`).join(" "));
