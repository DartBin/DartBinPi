import assert from "node:assert/strict";
import test from "node:test";
import {
  mergeDiscoveredModelNames,
  normalizeModelStem,
  shouldRefreshRollingUpstreamName,
} from "./model-display-name.ts";

test("normalizeModelStem strips snapshot dates and release tags", () => {
  assert.equal(normalizeModelStem("DeepSeek V4.1 Flash 1017"), "deepseekv41flash");
  assert.equal(normalizeModelStem("DeepSeek-V4.1-Flash-2026-12-14-preview"), "deepseekv41flash");
  assert.equal(normalizeModelStem("1017"), "");
});

test("shouldRefreshRollingUpstreamName refreshes rolling names and keeps user nicknames", () => {
  assert.equal(
    shouldRefreshRollingUpstreamName("DeepSeek V4.1 Flash 1017", "DeepSeek V4.1 Flash 1214", "deepseek-flash"),
    true,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("deepseek-flash", "DeepSeek V4.1 Flash 1214", "deepseek-flash"),
    true,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("1017", "DeepSeek V4.1 Flash 1214", "deepseek-flash"),
    true,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("My Custom Qwen4", "Qwen4 35B A3B", "qwen4-35b-a3b"),
    false,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("DeepSeek V4.1 Flash 1214", "DeepSeek V4.1 Flash 1214", "deepseek-flash"),
    false,
  );
});

test("mergeDiscoveredModelNames returns a mutable shallow array, keeps first discovered entry, and preserves fields", () => {
  const existing = [
    { id: "deepseek-flash", name: "DeepSeek V4.1 Flash 1017", contextWindow: 1_000_000 },
    { id: "qwen4", name: "My Custom Qwen4", maxTokens: 8192 },
    { id: "unlisted", name: "Keep Me" },
  ];
  const discovered = [
    { id: "deepseek-flash", name: "  DeepSeek V4.1 Flash 1214  " },
    { id: "deepseek-flash", name: "DeepSeek V4.1 Flash 9999" },
    { id: "qwen4", name: "Qwen4 Official" },
  ];

  const merged = mergeDiscoveredModelNames(existing, discovered);
  assert.notEqual(merged, existing);
  assert.deepEqual(merged, [
    { id: "deepseek-flash", name: "DeepSeek V4.1 Flash 1214", contextWindow: 1_000_000 },
    { id: "qwen4", name: "My Custom Qwen4", maxTokens: 8192 },
    { id: "unlisted", name: "Keep Me" },
  ]);

  const emptyMerged = mergeDiscoveredModelNames(existing, []);
  assert.notEqual(emptyMerged, existing);
  assert.deepEqual(emptyMerged, existing);
});
