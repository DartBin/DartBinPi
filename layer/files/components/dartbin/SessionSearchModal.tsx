"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { formatShortRelativeTime } from "@/lib/i18n/format";
import type { Locale } from "@/lib/i18n/types";
import { isHiddenRelation } from "@/lib/session-family";
import type { SessionSearchResponse, SessionSearchResult } from "@/lib/session-search";
import type { SessionInfo } from "@/lib/types";
import {
  isGlobalSessionSearchShortcut,
  OPEN_GLOBAL_SESSION_SEARCH_EVENT,
} from "@/lib/dartbin/session-search-shortcut";

interface SessionSearchModalProps {
  sessions: readonly SessionInfo[];
  onSelectResult: (session: SessionInfo, entryId?: string) => void;
}

interface ModalCopy {
  dialogLabel: string;
  placeholder: string;
  recentHeading: string;
  resultsHeading: (count: number, truncated?: boolean) => string;
  searching: string;
  emptyNoSessions: string;
  noMatches: (q: string) => string;
  titleMatchBadge: string;
  untitled: string;
  footerNav: string;
  footerOpen: string;
  footerClose: string;
}

const COPY: Partial<Record<Locale, ModalCopy>> & { en: ModalCopy } = {
  "zh-CN": {
    dialogLabel: "跨项目全局历史会话搜索",
    placeholder: "跨项目搜索历史提问、模型回复或会话标题（支持空格多词与 \"精确短语\"）…",
    recentHeading: "最近活跃会话（全部项目）",
    resultsHeading: (n, truncated) => `跨项目匹配到 ${n}${truncated ? "+" : ""} 条会话记录（已自动跳过工具输出噪音）`,
    searching: "正在检索全部项目会话记录…",
    emptyNoSessions: "暂无历史会话记录",
    noMatches: (q) => `未在任何项目的提问或回复中找到 “${q}”`,
    titleMatchBadge: "标题匹配",
    untitled: "未命名会话",
    footerNav: "↑↓ 选择",
    footerOpen: "↵ 跳转至会话段落",
    footerClose: "Esc 关闭",
  },
  "zh-TW": {
    dialogLabel: "跨專案全域歷史對話搜尋",
    placeholder: "跨專案搜尋歷史提問、模型回覆或標題（支援多關鍵字與 \"精確短語\"）…",
    recentHeading: "最近活躍工作階段（全部專案）",
    resultsHeading: (n, truncated) => `跨專案符合 ${n}${truncated ? "+" : ""} 筆紀錄（已略過工具輸出）`,
    searching: "正在檢索全部專案對話紀錄…",
    emptyNoSessions: "尚無歷史工作階段",
    noMatches: (q) => `未在任何專案的提問或回覆中找到「${q}」`,
    titleMatchBadge: "標題符合",
    untitled: "未命名工作階段",
    footerNav: "↑↓ 選擇",
    footerOpen: "↵ 跳轉至段落",
    footerClose: "Esc 關閉",
  },
  ko: {
    dialogLabel: "전체 프로젝트 세션 검색",
    placeholder: "모든 프로젝트의 질문, 답변 또는 제목 검색 (공백 다중어 및 \"정확한 구문\" 지원)…",
    recentHeading: "최근 활성 세션 (전체 프로젝트)",
    resultsHeading: (n, truncated) => `${n}${truncated ? "+" : ""}개 세션 일치 (도구 출력 제외)`,
    searching: "모든 프로젝트 세션 검색 중…",
    emptyNoSessions: "세션 기록이 없습니다",
    noMatches: (q) => `“${q}”와 일치하는 대화가 없습니다`,
    titleMatchBadge: "제목 일치",
    untitled: "제목 없는 세션",
    footerNav: "↑↓ 이동",
    footerOpen: "↵ 세션으로 이동",
    footerClose: "Esc 닫기",
  },
  en: {
    dialogLabel: "Search sessions across all projects",
    placeholder: "Search prompts, replies, or titles across all projects (supports multi-term & \"exact phrase\")…",
    recentHeading: "Recent sessions across all projects",
    resultsHeading: (n, truncated) => `${n}${truncated ? "+" : ""} matching sessions (tool output noise skipped)`,
    searching: "Searching across all project sessions…",
    emptyNoSessions: "No session history yet",
    noMatches: (q) => `No prompts or replies matched “${q}”`,
    titleMatchBadge: "Title match",
    untitled: "Untitled session",
    footerNav: "↑↓ Navigate",
    footerOpen: "↵ Jump to message",
    footerClose: "Esc Close",
  },
};

function projectBadgeName(session: SessionInfo): string {
  const raw = session.projectRoot || session.cwd || "";
  const parts = raw.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || raw || "workspace";
}

function sessionDisplayTitle(session: SessionInfo, fallback: string): string {
  const name = session.name?.trim() || session.firstMessage?.trim();
  if (!name) return fallback;
  return name.replace(/\s+/g, " ").slice(0, 96);
}

interface DisplayRow {
  key: string;
  session: SessionInfo;
  entryId?: string;
  titleMatch?: boolean;
  before?: string;
  match?: string;
  after?: string;
}

/**
 * Global cross-project session search modal (`⌘⇧F` / `Ctrl+Shift+F`).
 * Queries `/api/sessions/search` which scans `~/.pi/agent/sessions/**\/*.jsonl`
 * user & assistant text blocks (skipping tool outputs) with an mtime-backed cache.
 */
export function SessionSearchModal({ sessions, onSelectResult }: SessionSearchModalProps) {
  const { locale } = useI18n();
  const copy = COPY[locale] ?? COPY.en;

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<SessionSearchResult[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const recentRows = useMemo<DisplayRow[]>(() => {
    const visible = sessions.filter((s) => !isHiddenRelation(s.relation));
    visible.sort((a, b) => (a.modified < b.modified ? 1 : a.modified > b.modified ? -1 : 0));
    return visible.slice(0, 12).map((session) => ({
      key: `recent:${session.id}`,
      session,
      before: session.firstMessage && session.name && session.firstMessage.trim() !== session.name.trim()
        ? session.firstMessage.trim().replace(/\s+/g, " ").slice(0, 140)
        : undefined,
    }));
  }, [sessions]);

  const trimmedQuery = query.trim();

  const rows = useMemo<DisplayRow[]>(() => {
    if (!trimmedQuery) return recentRows;
    return results.map((hit, index) => ({
      key: `${hit.session.id}:${hit.entryId ?? "title"}:${index}`,
      session: hit.session,
      entryId: hit.entryId,
      titleMatch: hit.titleMatch,
      before: hit.before,
      match: hit.match,
      after: hit.after,
    }));
  }, [recentRows, results, trimmedQuery]);

  const openModal = useCallback(() => {
    setOpen(true);
    setActiveIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, []);

  const closeModal = useCallback(() => {
    setOpen(false);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isGlobalSessionSearchShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (open) {
          inputRef.current?.focus();
          inputRef.current?.select();
        } else {
          openModal();
        }
        return;
      }
      if (open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeModal();
      }
    };
    const onOpenRequest = () => openModal();

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener(OPEN_GLOBAL_SESSION_SEARCH_EVENT, onOpenRequest);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener(OPEN_GLOBAL_SESSION_SEARCH_EVENT, onOpenRequest);
    };
  }, [closeModal, open, openModal]);

  useEffect(() => {
    if (!open) return;
    if (!trimmedQuery) {
      setResults([]);
      setTruncated(false);
      setLoading(false);
      setActiveIndex(0);
      return;
    }

    setLoading(true);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sessions/search?q=${encodeURIComponent(trimmedQuery)}`, {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = (await res.json()) as SessionSearchResponse;
        if (!controller.signal.aborted) {
          setResults(Array.isArray(data.results) ? data.results : []);
          setTruncated(Boolean(data.truncated));
          setActiveIndex(0);
          setLoading(false);
        }
      } catch (err) {
        if (!controller.signal.aborted && !(err instanceof Error && err.name === "AbortError")) {
          setResults([]);
          setTruncated(false);
          setLoading(false);
        }
      }
    }, 150);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, trimmedQuery]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(`[data-search-idx="${activeIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open, rows.length]);

  const commitRow = useCallback((row: DisplayRow | undefined) => {
    if (!row) return;
    setOpen(false);
    onSelectResult(row.session, row.entryId);
  }, [onSelectResult]);

  if (!open || typeof document === "undefined") return null;

  const now = new Date();
  const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform || "");

  return createPortal(
    <div
      className="db-global-search-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeModal();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={copy.dialogLabel}
        className="db-global-search-modal"
      >
        <div className="db-global-search-bar">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="db-global-search-icon"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="7.5" />
            <path d="m20 20-3.8-3.8" />
          </svg>
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
                e.preventDefault();
                setActiveIndex((prev) => (rows.length ? (prev + 1) % rows.length : 0));
              } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
                e.preventDefault();
                setActiveIndex((prev) => (rows.length ? (prev - 1 + rows.length) % rows.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                commitRow(rows[activeIndex]);
              }
            }}
            placeholder={copy.placeholder}
            className="db-global-search-input"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
          />
          {query && (
            <button
              type="button"
              className="db-global-search-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label="Clear"
            >
              ×
            </button>
          )}
          <kbd className="db-global-search-kbd">{isMac ? "⌘⇧F" : "Ctrl+Shift+F"}</kbd>
        </div>

        <div className="db-global-search-subhead">
          <span>
            {!trimmedQuery
              ? copy.recentHeading
              : loading
              ? copy.searching
              : copy.resultsHeading(results.length, truncated)}
          </span>
        </div>

        <div ref={listRef} className="db-global-search-list" role="listbox">
          {rows.length === 0 ? (
            <div className="db-global-search-empty">
              {!trimmedQuery
                ? copy.emptyNoSessions
                : loading
                ? copy.searching
                : copy.noMatches(trimmedQuery)}
            </div>
          ) : (
            rows.map((row, idx) => {
              const selected = idx === activeIndex;
              const project = projectBadgeName(row.session);
              const title = sessionDisplayTitle(row.session, copy.untitled);
              const relTime = row.session.modified
                ? formatShortRelativeTime(row.session.modified, locale, now)
                : "";
              return (
                <button
                  key={row.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-search-idx={idx}
                  className={`db-global-search-row${selected ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => commitRow(row)}
                >
                  <div className="db-global-search-row-top">
                    <span className="db-global-search-project" title={row.session.projectRoot ?? row.session.cwd}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                      </svg>
                      <span>{project}</span>
                    </span>
                    <span className="db-global-search-title">{title}</span>
                    {row.titleMatch && (
                      <span className="db-global-search-badge">{copy.titleMatchBadge}</span>
                    )}
                    {relTime && <span className="db-global-search-time">{relTime}</span>}
                  </div>
                  {(row.match || row.before || row.after) && (
                    <div className="db-global-search-snippet">
                      {row.before && <span>{row.before}</span>}
                      {row.match && <mark className="db-global-search-mark">{row.match}</mark>}
                      {row.after && <span>{row.after}</span>}
                    </div>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div className="db-global-search-footer">
          <span>{copy.footerNav}</span>
          <span>{copy.footerOpen}</span>
          <span>{copy.footerClose}</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
