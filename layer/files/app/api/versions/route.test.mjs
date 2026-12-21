import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET } = await jiti.import("./route.ts");

test("reports the app and pi core versions without touching the network by default", async () => {
  const previousFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    return Response.json({});
  };
  try {
    const response = await GET(new Request("http://localhost/api/versions"));
    const body = await response.json();
    assert.match(body.app, /^\d+\.\d+\.\d+/);
    assert.match(body.piCore, /^\d+\.\d+\.\d+/);
    assert.equal(body.latest, null);
    assert.equal(body.error, null);
    assert.equal(called, false, "the plain read must not hit the npm registry");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("?check=1 asks the npm registry and reports the latest pi core", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /registry\.npmjs\.org/);
    return Response.json({ version: "9.9.9" });
  };
  try {
    const response = await GET(new Request("http://localhost/api/versions?check=1"));
    const body = await response.json();
    assert.equal(body.latest, "9.9.9");
    assert.equal(body.error, null);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
