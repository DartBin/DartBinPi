// DartBin layer: everything a chat session needs at start, kept out of the
// upstream files. lib/rpc-manager.ts keeps only the connection points: it asks
// this module for the chat's resource-loader options and tool policy, and
// applies them. The rules themselves live in lib/chat-workspace-policy.ts.
// See docs/agents/dartbin-layers.md ("bridge, do not align").
import type { InlineExtension, LoadExtensionsResult, SessionManager } from "@earendil-works/pi-coding-agent";
import { ChatFileGrants, isNetworkExposedServer } from "../chat-file-access";
import { createChatDownloadsExtension } from "../chat-downloads-tool";
import { createChatFolder, isChatFolderPath, isChatRootPath, isChatWorkspacePath } from "../chat-workspace";
import { appendChatUnlock, readChatUnlocked } from "../chat-unlock";
import { chatInstructionsSection, readChatSettings } from "../chat-settings";
import { createArtifactGuideExtension } from "../artifact-guide-extension";
import { SUBAGENT_CONTROL_TOOL_NAMES } from "../subagents";
import type { SessionEntry } from "../types";
import {
  CHAT_FOLDER_TOOL_NAMES,
  CHAT_READ_TOOL_NAME,
  chatWorkspacePrompt,
  createChatWorkspaceExtension,
  isChatToolAllowed,
  withoutAgentDelegation,
} from "../chat-workspace-policy";

/** The subset of the SDK session the chat policy reads. */
export interface ChatSessionLike {
  getAllTools(): { name: string }[];
  resourceLoader: { getSkills(): { skills: { filePath: string; baseDir?: string }[] } };
}

export interface ChatResourceLoaderOptions {
  noContextFiles: true;
  systemPrompt: string;
  extensionFactories: InlineExtension[];
  extensionsOverride?: (base: LoadExtensionsResult) => LoadExtensionsResult;
}

export interface ChatSessionSetup {
  isChat: boolean;
  folder: boolean;
  unlocked: boolean;
  /** True when the chat may touch this computer's files (not a network-exposed server). */
  filesEnabled: boolean;
  /** Chat sessions never reload a project's extensions for trust. */
  skipsProjectTrust: boolean;
  /** Remember the created session, so the policy can read its skills. */
  bind(session: ChatSessionLike): void;
  /** Resource-loader options for the chat, given the builtins rpc-manager created. */
  resourceLoaderOptions(builtins: { extensions?: InlineExtension[] } | undefined): ChatResourceLoaderOptions;
  /** The active tools a chat may keep, filtered by the policy. */
  restrictTools(session: ChatSessionLike, names: readonly string[]): string[];
  /** What a chat starts with before the policy narrows it. */
  initialToolNames(): readonly string[];
}

const CHAT_DELEGATION_TOOL_NAMES: ReadonlySet<string> = new Set(SUBAGENT_CONTROL_TOOL_NAMES);

/** Whether `startRpcSession` must asynchronously create a per-chat folder before starting. */
export function needsChatFolder(cwd: string | undefined): boolean {
  return Boolean(cwd && isChatRootPath(cwd));
}

/** A new chat asked for from the chat root gets its own folder; any other cwd is unchanged. */
export async function resolveChatSessionCwd(cwd: string | undefined): Promise<string | undefined> {
  if (!cwd || !isChatRootPath(cwd)) return cwd;
  return createChatFolder();
}

/** Whether a chat session currently has computer access enabled. */
export function isSessionChatUnlocked(cwd: string, entries: readonly SessionEntry[]): boolean {
  return isChatFolderPath(cwd) && !isNetworkExposedServer() && readChatUnlocked(entries);
}

/** Validate whether `cwd` can toggle computer access to `unlocked`. */
export function validateChatUnlock(cwd: string, unlocked: boolean): void {
  if (unlocked && isNetworkExposedServer()) {
    throw new Error("A chat cannot use this computer while the server is open to other machines.");
  }
  if (!isChatFolderPath(cwd)) {
    throw new Error("Only a chat with its own folder can use the computer.");
  }
}

/** Validate and persist a chat unlock choice onto a SessionManager. */
export function applyChatUnlock(sessionManager: SessionManager, unlocked: boolean): void {
  validateChatUnlock(sessionManager.getCwd(), unlocked);
  appendChatUnlock(sessionManager, unlocked);
}

/** Decides nothing itself: `isChat` is false for any project session, and every chat branch is the policy's. */
export function chatSessionSetup(cwd: string, entries: readonly SessionEntry[] = []): ChatSessionSetup {
  const isChat = isChatWorkspacePath(cwd);
  const folder = isChat && isChatFolderPath(cwd);
  const unlocked = isChat && isSessionChatUnlocked(cwd, entries);
  const filesEnabled = isChat && !isNetworkExposedServer();
  // Files the user names or the chat saves act on this computer, so they are
  // off when the server accepts connections from other machines.
  const grants = filesEnabled && !unlocked ? new ChatFileGrants() : undefined;
  const sessionRef: { current?: ChatSessionLike } = {};

  return {
    isChat,
    folder,
    unlocked,
    filesEnabled,
    skipsProjectTrust: isChat,
    bind(session) {
      sessionRef.current = session;
    },
    resourceLoaderOptions(builtins) {
      return {
        // Extensions, skills, prompt templates and MCP load as in a project, but no
        // global, ancestor or project instructions may leak into a chat's prompt.
        noContextFiles: true,
        systemPrompt: chatWorkspacePrompt(filesEnabled, { folder, unlocked }),
        extensionFactories: [
          ...(builtins?.extensions ?? []),
          createArtifactGuideExtension(),
          // A chat with a folder saves into it; only a legacy chat still saves to Downloads.
          ...(grants && !folder ? [createChatDownloadsExtension({ grants })] : []),
          createChatWorkspaceExtension({
            getSkills: () => sessionRef.current?.resourceLoader.getSkills().skills ?? [],
            getCwd: () => cwd,
            getInstructions: () => chatInstructionsSection(readChatSettings()),
            getExtraTools: () => readChatSettings().allowedTools,
            folder,
            unrestricted: unlocked,
            ...(grants ? { grants } : {}),
          }),
        ],
        // An unlocked chat has every tool, so extensions that hand work to an agent may load too.
        ...(unlocked
          ? {}
          : {
              extensionsOverride: (base: LoadExtensionsResult) =>
                withoutAgentDelegation(base, CHAT_DELEGATION_TOOL_NAMES),
            }),
      };
    },
    restrictTools(session, names) {
      if (unlocked) return [...names];
      const registered = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
      const extra = new Set(readChatSettings().allowedTools);
      return names.filter((name) => isChatToolAllowed(registered.get(name) ?? { name }, extra, folder));
    },
    initialToolNames() {
      return folder ? CHAT_FOLDER_TOOL_NAMES : [CHAT_READ_TOOL_NAME];
    },
  };
}
