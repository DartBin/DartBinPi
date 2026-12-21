import assert from "node:assert/strict";
import test from "node:test";
import { formatRuntimeBundleLabel } from "./runtime-bundle.ts";

test("formatRuntimeBundleLabel keeps legacy pi-only versions bare and formats bundle ids cleanly", () => {
  assert.equal(formatRuntimeBundleLabel("1.10.1"), "1.10.1");
  assert.equal(formatRuntimeBundleLabel("1.10.0_web-0.23.0"), "1.10.0 (web v0.23.0)");
  assert.equal(
    formatRuntimeBundleLabel("1.10.0_web-0.23.0_0123456789abcdef"),
    "1.10.0 (web v0.23.0 · 01234567)",
  );
  assert.equal(formatRuntimeBundleLabel("1.10.0_abcdef12"), "1.10.0 (abcdef12)");
  assert.equal(formatRuntimeBundleLabel("custom-id"), "custom-id");
});
