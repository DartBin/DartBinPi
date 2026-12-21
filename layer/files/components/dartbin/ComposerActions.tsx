"use client";

import { useI18n } from "@/hooks/useI18n";

interface Props {
  streaming: boolean;
  compact: boolean;
  isMobile: boolean;
  inEditorRow: boolean;
  useCtrlEnter: boolean;
  canSend: boolean;
  canQueue: boolean;
  canOpenSideChat: boolean;
  onSend: () => void;
  onQueue: (mode: "steer" | "followup") => void;
  showSteer: boolean;
  showFollowUp: boolean;
  onSideChat?: () => void;
}

export function ComposerActions({
  streaming, compact, isMobile, inEditorRow, useCtrlEnter, canSend, canQueue, canOpenSideChat,
  onSend, onQueue, showSteer, showFollowUp, onSideChat,
}: Props) {
  const { t } = useI18n();

  return streaming ? (
    <div style={{ display: "flex", alignItems: "stretch", gap: 6, flexShrink: 0, alignSelf: inEditorRow ? "flex-end" : "center" }}>
      {onSideChat && (
        <button
          type="button"
          onClick={onSideChat}
          disabled={!canOpenSideChat}
          title={t("chat.sideChatHint")}
          aria-label={t("chat.sideChat")}
          className={`bg-transparent ${canOpenSideChat ? "cursor-pointer text-text-muted hover:bg-bg-hover hover:text-text" : "cursor-not-allowed text-text-dim"}`}
          style={{
            width: 30,
            height: 30,
            display: "grid", placeItems: "center",
            padding: 0,
            border: "1px solid var(--border)",
            borderRadius: 999,
          }}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" /><path d="M13 8.5v7M9.5 12h7" />
          </svg>
        </button>
      )}
      {showSteer && (
        <button
          onClick={() => onQueue("steer")}
          disabled={!canQueue}
          title={t("chat.steerHint")}
          aria-label={t("chat.steer")}
          style={{
            display: "flex", alignItems: "center", gap: 5,
            height: 30,
            padding: "0 11px",
            background: canQueue ? "rgba(234,179,8,0.12)" : "none",
            border: "1px solid rgba(234,179,8,0.35)",
            borderRadius: 999,
            color: canQueue ? "rgba(180,130,0,1)" : "var(--text-dim)",
            cursor: canQueue ? "pointer" : "not-allowed",
            fontSize: 12, fontWeight: 600, letterSpacing: "-0.01em",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M5 1 L9 5 L5 9" /><line x1="1" y1="5" x2="9" y2="5" />
          </svg>
          <span className="chat-composer-run-label">{t("chat.steer")}</span>
        </button>
      )}
      {showFollowUp && (
        <button
          onClick={() => onQueue("followup")}
          disabled={!canQueue}
          title={`${t("chat.followUpHint")} (${useCtrlEnter ? "Ctrl/Cmd+" : ""}Alt/Option+Enter)`}
          aria-label={t("chat.followUp")}
          aria-keyshortcuts={useCtrlEnter ? "Control+Alt+Enter Meta+Alt+Enter" : "Alt+Enter"}
          style={{
            display: "flex", alignItems: "center", gap: 5,
            height: 30,
            padding: "0 11px",
            background: canQueue ? "rgba(129,140,248,0.12)" : "none",
            border: "1px solid rgba(129,140,248,0.35)",
            borderRadius: 999,
            color: canQueue ? "rgba(99,102,241,1)" : "var(--text-dim)",
            cursor: canQueue ? "pointer" : "not-allowed",
            fontSize: 12, fontWeight: 600, letterSpacing: "-0.01em",
          }}
        >
          <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <line x1="5" y1="1" x2="5" y2="6" /><polyline points="2.5 3.5 5 1 7.5 3.5" />
            <line x1="2" y1="9" x2="8" y2="9" />
          </svg>
          <span className="chat-composer-run-label">{t("chat.followUp")}</span>
        </button>
      )}
    </div>
  ) : compact ? (
    <button
      onClick={onSend}
      disabled={!canOpenSideChat}
      title={t("chat.send")}
      aria-label={t("chat.send")}
      style={{
        flexShrink: 0,
        alignSelf: "flex-end",
        display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
        padding: "7px 14px",
        background: canSend ? "var(--accent)" : "var(--bg-panel)",
        border: "none",
        borderRadius: 8,
        color: canSend ? "var(--accent-contrast)" : "var(--text-dim)",
        cursor: canSend ? "pointer" : "not-allowed",
        fontSize: 13,
        fontWeight: 600,
        letterSpacing: "-0.01em",
        boxShadow: canSend ? "0 1px 3px color-mix(in srgb, var(--accent) 25%, transparent)" : "none",
        transition: "background 0.15s, box-shadow 0.15s",
      }}
    >
      <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <line x1="2" y1="7" x2="11" y2="7" />
        <polyline points="7.5 3 12 7 7.5 11" />
      </svg>
      {t("chat.send")}
    </button>
  ) : (
    <button
      onClick={onSend}
      disabled={!canOpenSideChat}
      title={t("chat.send")}
      aria-label={t("chat.send")}
      className="composer-send-button"
      data-ready={canSend ? "true" : undefined}
      style={{
        flexShrink: 0,
        display: "flex", alignItems: "center", justifyContent: "center",
        width: isMobile ? 34 : 30,
        height: isMobile ? 34 : 30,
        padding: 0,
        background: canSend ? "var(--text)" : "var(--bg-subtle)",
        border: "none",
        borderRadius: 999,
        color: canSend ? "var(--surface)" : "var(--text-dim)",
        cursor: canSend ? "pointer" : "not-allowed",
        marginLeft: 2,
        transition: "background 0.15s, box-shadow 0.15s, transform 0.12s",
      }}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <line x1="12" y1="19" x2="12" y2="5" />
        <polyline points="6 11 12 5 18 11" />
      </svg>
    </button>
  );
}
