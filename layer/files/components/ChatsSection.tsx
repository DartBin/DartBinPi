"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { describeProjectChoices, type ProjectChoice } from "@/lib/new-session-context";
import type { SessionInfo } from "@/lib/types";

interface Props {
  /** The chat sessions, already classified by the server (workspaceKind "chat"). */
  sessions: readonly SessionInfo[];
  selectedSessionId: string | null;
  runningSessionIds: ReadonlySet<string>;
  onSelect: (session: SessionInfo) => void;
  projects?: readonly ProjectChoice[];
  onContinueInProject?: (chat: SessionInfo, project: ProjectChoice) => void;
}

/**
 * The Chats section above the project tree: abcwyc's non-project conversations,
 * kept out of the project groups (and their trust / worktree handling). The
 * server classifies them (lib/chat-workspace.ts); this only lists them.
 */
export function ChatsSection({
  sessions,
  selectedSessionId,
  runningSessionIds,
  onSelect,
  projects = [],
  onContinueInProject,
}: Props) {
  const { t, locale } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [menu, setMenu] = useState<{ session: SessionInfo; top: number; left: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const describedProjects = useMemo(() => describeProjectChoices([...projects]), [projects]);

  useEffect(() => {
    if (!menu) return;
    const onMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  if (sessions.length === 0) return null;

  return (
    <div className="db-chats-section">
      <button
        type="button"
        onClick={() => setCollapsed((value) => !value)}
        aria-expanded={!collapsed}
        className="db-chats-section-header"
      >
        <svg
          width="10"
          height="10"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`db-chats-chevron${collapsed ? " is-collapsed" : ""}`}
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
        <span>{t("sidebar.chats")}</span>
        <span className="db-chats-count">{sessions.length}</span>
      </button>
      {!collapsed && (
        <div className="db-chats-list">
          {sessions.map((session) => {
            const selected = session.id === selectedSessionId;
            const running = runningSessionIds.has(session.id);
            const title = session.name || session.firstMessage || session.id;
            const canContinue = Boolean(onContinueInProject && describedProjects.length > 0 && !running);
            return (
              <div
                key={session.id}
                className={`db-chats-row${selected ? " is-selected" : ""}`}
              >
                <button
                  type="button"
                  onClick={() => onSelect(session)}
                  aria-current={selected ? "page" : undefined}
                  title={title}
                  className="db-chats-row-main"
                >
                  {running ? (
                    <span aria-hidden="true" className="db-chats-running-dot" />
                  ) : (
                    <span aria-hidden="true" className="db-chats-glyph">✦</span>
                  )}
                  <span className="db-chats-title">{title}</span>
                  <span className="db-chats-time">{formatRelativeTime(session.modified, locale)}</span>
                </button>
                {canContinue && (
                  <button
                    type="button"
                    aria-label={t("sidebar.continueInProject")}
                    title={t("sidebar.continueInProject")}
                    className="db-chats-more-btn"
                    onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setMenu((current) => (
                        current?.session.id === session.id
                          ? null
                          : { session, top: rect.bottom + 4, left: Math.max(8, rect.right - 200) }
                      ));
                    }}
                  >
                    ⋯
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {menu && typeof document !== "undefined" && createPortal(
        <div
          ref={menuRef}
          className="project-view-menu native-popover app-menu"
          role="menu"
          aria-label={t("sidebar.continueInProject")}
          style={{ top: menu.top, left: menu.left, minWidth: 200, maxWidth: 280 }}
        >
          <div className="db-chats-menu-heading">
            {t("sidebar.continueInProject")}
          </div>
          {describedProjects.map(({ choice, name, note }) => (
            <button
              key={choice.key}
              type="button"
              role="menuitem"
              title={choice.root}
              onClick={() => {
                const target = menu.session;
                setMenu(null);
                onContinueInProject?.(target, choice);
              }}
            >
              <span className="db-chats-menu-name">{name}</span>
              {note && <span className="db-chats-menu-note">{note}</span>}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
