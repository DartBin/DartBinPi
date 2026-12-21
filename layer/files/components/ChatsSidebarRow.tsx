"use client";

import { useState } from "react";
import { useI18n } from "@/hooks/useI18n";

interface Props {
  /** Starts a new chat in the given workspace cwd (the composer opens there). */
  onOpen: (cwd: string) => void;
}

/**
 * The Chats entry under the toolbar: opens a fresh composer in the hidden chat
 * workspace, where the server confines the run to its own folder.
 */
export function ChatsSidebarRow({ onOpen }: Props) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const response = await fetch("/api/chat-workspace", { cache: "no-store" });
      const data = await response.json() as { cwd?: string };
      if (response.ok && data.cwd) onOpen(data.cwd);
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="sidebar-header-row sidebar-scheduled-row sidebar-chats-row"
      onClick={() => void start()}
      title={t("sidebar.chats")}
      disabled={busy}
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
      <span className="sidebar-scheduled-label">{t("sidebar.chats")}</span>
    </button>
  );
}
