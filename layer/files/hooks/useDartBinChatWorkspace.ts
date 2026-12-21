"use client";

import { useCallback, useRef } from "react";
import { useChatAccess } from "@/hooks/useChatAccess";
import { useI18n } from "@/hooks/useI18n";
import { lastTurnHitChatShellBlock } from "@/lib/chat-shell-block";
import type { SessionInfo, SessionWorkspaceKind } from "@/lib/types";

export function useDartBinChatWorkspace(
  session: SessionInfo | null,
  workspaceKind: SessionWorkspaceKind | undefined,
  newSessionCwd: string | null,
) {
  const chatOnly = workspaceKind === "chat" || session?.workspaceKind === "chat";
  const projectCwd = session?.cwd ?? newSessionCwd;
  const attachmentCwd = chatOnly ? (session?.chatFolder ? session.cwd : undefined) : projectCwd;
  const unlocked = useRef(false);
  const isUnlocked = useCallback(() => unlocked.current, []);

  return {
    chatOnly,
    sessionId: session?.id,
    // Only a server-declared chat folder can receive attachments or resolve
    // message files. Keep the composer itself out of project file completion.
    attachmentCwd,
    messageCwd: attachmentCwd ?? undefined,
    composerCwd: chatOnly ? undefined : projectCwd,
    unlocked,
    isUnlocked,
  };
}

export function useDartBinChatWorkspaceAccess(
  workspace: ReturnType<typeof useDartBinChatWorkspace>,
  {
    isNew,
    sessionBusy,
    messages,
    onRebuilt,
    addNotice,
    send,
  }: {
    isNew: boolean;
    sessionBusy: boolean;
    messages: Parameters<typeof lastTurnHitChatShellBlock>[0];
    onRebuilt: () => void | Promise<void>;
    addNotice: (notice: { type: "error"; message: string }) => void;
    send: (message: string) => unknown;
  },
) {
  const { t } = useI18n();
  const access = useChatAccess(workspace.sessionId, workspace.chatOnly && Boolean(workspace.sessionId) && !isNew, onRebuilt);
  workspace.unlocked.current = Boolean(access?.state.unlocked);

  const needsShell = Boolean(
    access?.state.available && !access.state.unlocked && !sessionBusy && lastTurnHitChatShellBlock(messages),
  );
  const toggleUnlocked = useCallback((nextUnlocked: boolean) => {
    if (sessionBusy) {
      addNotice({ type: "error", message: t("chat.chatUnlockBusy") });
      return;
    }
    void access?.setUnlocked(nextUnlocked);
  }, [access, addNotice, sessionBusy, t]);

  function allowShell() {
    void access?.setUnlocked(true).then((ok) => {
      if (ok) void send(t("chat.chatShellPromptContinue"));
    });
  }

  return { access, needsShell, toggleUnlocked, allowShell };
}
