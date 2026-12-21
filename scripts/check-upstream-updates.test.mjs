import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compareSemver, evaluatePatchQueue, parseSemver } from "./check-upstream-updates.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("compareSemver parses optional v-prefix and orders versions correctly", () => {
  assert.deepEqual(parseSemver("v0.23.0"), [0, 23, 0]);
  assert.equal(compareSemver("v0.23.0", "0.22.2") > 0, true);
  assert.equal(compareSemver("1.10.0", "1.10.0"), 0);
  assert.equal(compareSemver("0.22.2", "v0.23.0") < 0, true);
  assert.equal(compareSemver("0.23.0-rc.1", "0.23.0"), null);
});

test("evaluatePatchQueue applies all subsystem patches cleanly on pinned v0.23.0", () => {
  const pin = JSON.parse(readFileSync(join(root, "vendor", "pi-web.pin"), "utf8"));
  const ownership = JSON.parse(readFileSync(join(root, "scripts", "dartbin-ownership.json"), "utf8"));
  const report = evaluatePatchQueue(root, pin.commit, { allowOverrides: ownership.assetOverrides ?? [] });
  assert.equal(report.clean, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.fileCollisions, []);
  assert.deepEqual(report.assetCollisions, []);
  assert.equal(report.patches.length, 6);
  assert.ok(report.patches.every((p) => p.ok));
});
