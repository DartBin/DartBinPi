"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ChatAccessControls } from "@/hooks/useChatAccess";

/**
 * The chat rows of the composer's run menu: what this chat can do now, where its files are,
 * and the switch that lets it use the computer. A legacy chat (no folder) shows only the
 * description. The switch asks the parent, which holds the confirmation.
 */
export function ChatAccessRows({
  access,
  onToggleUnlocked,
}: {
  access: ChatAccessControls | null;
  onToggleUnlocked: (nextUnlocked: boolean) => void;
}) {
  const { t } = useI18n();
  const folder = access?.state.folder ?? null;
  const unlocked = access?.state.unlocked ?? false;
  // No answer yet means a chat that is about to start (every new chat gets a folder) or one
  // whose state is still loading; only the server's answer marks a legacy chat.
  const legacy = access !== null && access.state.folder === null;
  const description = unlocked
    ? t("chat.chatUnlockedDescription")
    : legacy ? t("chat.chatOnlyDescription") : t("chat.chatFolderDescription");

  return (
    <>
      <div
        className="composer-menu-row"
        role="menuitem"
        aria-disabled="true"
        data-active="true"
        title={description}
      >
        <span style={{ flex: 1 }}>{unlocked ? t("chat.chatUnlocked") : t("chat.chatWorkspace")}</span>
        <span style={{ fontSize: "var(--fs-micro)", color: "var(--text-dim)", marginLeft: 8, whiteSpace: "normal", maxWidth: 260 }}>
          {description}
        </span>
      </div>
      {folder && (
        <button
          type="button"
          className="composer-menu-row"
          role="menuitem"
          onClick={() => void access?.reveal()}
          title={folder}
        >
          <span style={{ flex: 1 }}>{t("chat.chatFolderReveal")}</span>
        </button>
      )}
      {access?.state.available && (
        <button
          type="button"
          className="composer-menu-row"
          role="menuitemcheckbox"
          aria-checked={unlocked}
          disabled={access.busy}
          onClick={() => onToggleUnlocked(!unlocked)}
        >
          <span style={{ flex: 1 }}>{t("chat.chatUnlockToggle")}</span>
          <span
            className="chat-access-switch"
            data-on={unlocked || undefined}
            aria-hidden="true"
          />
        </button>
      )}
      {access?.error && (
        <div role="alert" style={{ padding: "4px 9px", fontSize: "var(--fs-micro)", color: "var(--danger)", whiteSpace: "normal", maxWidth: 320 }}>
          {access.error}
        </div>
      )}
    </>
  );
}

/**
 * Self-contained chat access button + upward menu mounted in ChatInput in place of
 * the project tool-preset dropdown when `chatOnly` is active.
 */
export function ChatAccessMenu({
  access,
  onToggleUnlocked,
  isMobile,
  controlsMenuOpen,
  controlSize,
}: {
  access: ChatAccessControls | null;
  onToggleUnlocked?: (nextUnlocked: boolean) => void;
  isMobile: boolean;
  controlsMenuOpen: boolean;
  controlSize: number;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const unlocked = Boolean(access?.state.unlocked);
  const legacy = access !== null && access.state.folder === null;
  const label = t(unlocked ? "chat.chatUnlocked" : "chat.chatWorkspace");
  const description = unlocked
    ? t("chat.chatUnlockedDescription")
    : legacy ? t("chat.chatOnlyDescription") : t("chat.chatFolderDescription");

  return (
    <div ref={rootRef} style={{ position: isMobile ? "static" : "relative" }}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title={`${label}: ${description}`}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          padding: isMobile ? "0 10px" : "8px 12px",
          width: isMobile ? "auto" : undefined,
          height: controlSize,
          background: open ? "var(--bg-hover)" : "none",
          border: "none",
          borderRadius: 9,
          color: unlocked ? "var(--accent)" : "var(--text-muted)",
          cursor: "pointer",
          fontSize: 12,
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--bg-hover)";
          if (!unlocked) e.currentTarget.style.color = "var(--text)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = open ? "var(--bg-hover)" : "none";
          if (!unlocked) e.currentTarget.style.color = "var(--text-muted)";
        }}
      >
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
        {(!isMobile || controlsMenuOpen) && <span style={{ whiteSpace: "nowrap" }}>{label}</span>}
        {(!isMobile || controlsMenuOpen) && (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)", flexShrink: 0 }} aria-hidden="true">
            <polyline points="2 3.5 5 6.5 8 3.5" />
          </svg>
        )}
      </button>
      {open && (
        <div
          className="motion-open-up db-agy-menu"
          role="menu"
          style={{
            position: "absolute",
            bottom: "calc(100% + 6px)",
            right: 0,
            maxWidth: isMobile ? "calc(100vw - 16px)" : undefined,
            zIndex: 100,
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
            overflow: "hidden",
            minWidth: 240,
            padding: 4,
          }}
        >
          <div className="composer-menu-heading">{t("chat.toolsHeading")}</div>
          <ChatAccessRows
            access={access}
            onToggleUnlocked={(next) => {
              setOpen(false);
              onToggleUnlocked?.(next);
            }}
          />
        </div>
      )}
    </div>
  );
}
