// The bridge's own contract: a chat cwd is classified, a project cwd is not,
// and the policy the main tree used to keep inline is still applied.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const agentDir = mkdtempSync(join(tmpdir(), "chat-session-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url);
const { chatSessionSetup, resolveChatSessionCwd } = await jiti.import("./chat-session.ts");
const { chatWorkspaceDir } = await jiti.import("../chat-workspace.ts");
const { CHAT_WORKSPACE_EXTENSION_NAME } = await jiti.import("../chat-workspace-policy.ts");

test("only a chat workspace cwd is classified as a chat", async () => {
  assert.equal(chatSessionSetup("C:\\work\\project", []).isChat, false);
  const legacy = chatSessionSetup(chatWorkspaceDir(agentDir), []);
  assert.equal(legacy.isChat, true);
  assert.equal(legacy.folder, false);
  const folder = chatSessionSetup(join(chatWorkspaceDir(agentDir), "abc"), []);
  assert.equal(folder.isChat, true);
  assert.equal(folder.folder, true);
  // A project cwd keeps its path; the chat root is only a request, and the
  // session runs in a folder created under it.
  assert.equal(await resolveChatSessionCwd("C:\\work\\project"), "C:\\work\\project");
  const folderCwd = await resolveChatSessionCwd(chatWorkspaceDir(agentDir));
  assert.ok(folderCwd.startsWith(chatWorkspaceDir(agentDir)));
  assert.notEqual(folderCwd, chatWorkspaceDir(agentDir));
});

test("a chat gets no context files and loads the chat policy extension", () => {
  const chat = chatSessionSetup(join(chatWorkspaceDir(agentDir), "abc"), []);
  const options = chat.resourceLoaderOptions(undefined);
  assert.equal(options.noContextFiles, true);
  assert.ok(options.systemPrompt.length > 0);
  assert.ok(options.extensionFactories.some((extension) => extension.name === CHAT_WORKSPACE_EXTENSION_NAME));
  // A project session never asks for these options.
  assert.equal(chatSessionSetup("C:\\work\\project", []).isChat, false);
});

test("the chat tool policy keeps read and drops the shell", () => {
  const chat = chatSessionSetup(join(chatWorkspaceDir(agentDir), "abc"), []);
  const tools = [{ name: "read" }, { name: "bash" }, { name: "powershell" }, { name: "write" }];
  const session = {
    getAllTools: () => tools,
    resourceLoader: { getSkills: () => ({ skills: [] }) },
  };
  const kept = chat.restrictTools(session, tools.map((tool) => tool.name));
  assert.ok(kept.includes("read"));
  assert.ok(!kept.includes("bash"));
  assert.ok(!kept.includes("powershell"));
});

test("an unlocked folder chat keeps shell tools while a legacy chat stays locked", () => {
  const unlockEntry = { type: "custom", id: "1", parentId: null, timestamp: new Date().toISOString(), customType: "pi-web:chat-unlock", data: { version: 1, unlocked: true } };
  const legacy = chatSessionSetup(chatWorkspaceDir(agentDir), [unlockEntry]);
  assert.equal(legacy.unlocked, false);
  const folder = chatSessionSetup(join(chatWorkspaceDir(agentDir), "abc"), [unlockEntry]);
  assert.equal(folder.unlocked, true);
  const tools = [{ name: "read" }, { name: "bash" }, { name: "powershell" }, { name: "write" }];
  const session = {
    getAllTools: () => tools,
    resourceLoader: { getSkills: () => ({ skills: [] }) },
  };
  const kept = folder.restrictTools(session, tools.map((tool) => tool.name));
  assert.deepEqual(kept, ["read", "bash", "powershell", "write"]);
});
