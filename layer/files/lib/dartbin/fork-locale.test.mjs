import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { brandProductMessages } = await jiti.import("./fork-locale.ts");
const { getLocalePlugin, getSupportedLocales } = await jiti.import("../i18n/registry.ts");

test("brandProductMessages replaces exact Pi Web without touching env vars or package names", () => {
  const result = brandProductMessages({
    a: "Pi Web refused this request.",
    b: "References PI_WEB_PASSWORD. Pi Web refuses it; pi-web CLI notes stay.",
    c: "No brand here",
  });
  assert.equal(result.a, "DartBin Pi refused this request.");
  assert.equal(result.b, "References PI_WEB_PASSWORD. DartBin Pi refuses it; pi-web CLI notes stay.");
  assert.equal(result.c, "No brand here");
});

test("all registered locales (including ru) have Pi Web replaced at runtime", () => {
  for (const locale of getSupportedLocales()) {
    const plugin = getLocalePlugin(locale);
    assert.ok(plugin, `missing locale ${locale}`);
    const leftover = Object.entries(plugin.messages).filter(([, value]) => value.includes("Pi Web"));
    assert.deepEqual(leftover, [], `${locale} still contains unbranded "Pi Web" strings`);
  }
  assert.equal(getLocalePlugin("en")?.messages["workspace.selectProject"], "Select a project directory from the sidebar");
  assert.ok(getLocalePlugin("ru")?.messages["sidebar.brandLabel"]?.includes("DartBin Pi"));
});
