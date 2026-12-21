import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  buildTerminalDeepLinkCommand,
  parseDartBinDeepLink,
} = await jiti.import("./deep-link.ts");

test("deep-link: parses workspace/cwd and session parameters across URL forms", () => {
  assert.deepEqual(
    parseDartBinDeepLink("dartbin-pi://open?workspace=/Volumes/N3500/dartbinagent&session=sess-123"),
    { cwd: "/Volumes/N3500/dartbinagent", session: "sess-123" },
  );

  assert.deepEqual(
    parseDartBinDeepLink("dartbin-pi://open?cwd=%2FUsers%2Fdemo%2F%E5%B0%81%E7%A5%9E%E6%A6%9C"),
    { cwd: "/Users/demo/封神榜", session: null },
  );

  assert.deepEqual(
    parseDartBinDeepLink("dartbin-pi://session/abc-uuid-99"),
    { cwd: null, session: "abc-uuid-99" },
  );

  assert.deepEqual(
    parseDartBinDeepLink({ workspace: "C:\\Projects\\demo", session: "win-1" }),
    { cwd: "C:\\Projects\\demo", session: "win-1" },
  );

  assert.equal(parseDartBinDeepLink("https://example.com/open?cwd=/tmp"), null);
  assert.equal(parseDartBinDeepLink(""), null);
});

test("deep-link: builds platform-appropriate terminal one-liner commands", () => {
  assert.match(buildTerminalDeepLinkCommand("mac").command, /^open "dartbin-pi:\/\/open\?workspace=\$\(pwd\)"$/);
  assert.match(buildTerminalDeepLinkCommand("windows").command, /^Start-Process "dartbin-pi:\/\/open\?workspace=\$PWD"$/);
  assert.match(buildTerminalDeepLinkCommand("linux").command, /^xdg-open "dartbin-pi:\/\/open\?workspace=\$\(pwd\)"$/);
});
