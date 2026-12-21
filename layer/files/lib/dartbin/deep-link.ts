"use client";

import { useEffect, useRef } from "react";
import { isTauriDesktop } from "../desktop-updater";

export const DARTBIN_DEEP_LINK_EVENT = "dartbin:deep-link";

export interface DartBinDeepLinkTarget {
  cwd: string | null;
  session: string | null;
}

function cleanParam(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Parses either a raw `dartbin-pi://...` URL string or a structured payload
 * emitted by the Tauri Rust shell (`{ cwd, workspace, session, raw }`).
 *
 * Supported URL forms:
 * - `dartbin-pi://open?workspace=/path/to/project&session=<id>`
 * - `dartbin-pi://open?cwd=/path/to/project`
 * - `dartbin-pi://session/<id>`
 * - `dartbin-pi://workspace?path=/path/to/project`
 */
export function parseDartBinDeepLink(input: unknown): DartBinDeepLinkTarget | null {
  if (!input) return null;

  if (typeof input === "object") {
    const record = input as {
      cwd?: unknown;
      workspace?: unknown;
      path?: unknown;
      session?: unknown;
      sessionId?: unknown;
      raw?: unknown;
    };
    const directCwd =
      cleanParam(typeof record.cwd === "string" ? record.cwd : null) ??
      cleanParam(typeof record.workspace === "string" ? record.workspace : null) ??
      cleanParam(typeof record.path === "string" ? record.path : null);
    const directSession =
      cleanParam(typeof record.session === "string" ? record.session : null) ??
      cleanParam(typeof record.sessionId === "string" ? record.sessionId : null);

    if (directCwd || directSession) {
      return { cwd: directCwd, session: directSession };
    }
    if (typeof record.raw === "string") {
      return parseDartBinDeepLink(record.raw);
    }
    return null;
  }

  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!/^dartbin-pi:\/\//i.test(raw)) return null;

  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    const pathSegments = parsed.pathname
      .split("/")
      .map((s) => {
        try {
          return decodeURIComponent(s.trim());
        } catch {
          return s.trim();
        }
      })
      .filter(Boolean);

    const cwd =
      cleanParam(parsed.searchParams.get("cwd")) ??
      cleanParam(parsed.searchParams.get("workspace")) ??
      cleanParam(parsed.searchParams.get("path"));

    let session =
      cleanParam(parsed.searchParams.get("session")) ??
      cleanParam(parsed.searchParams.get("sessionId")) ??
      cleanParam(parsed.searchParams.get("id"));

    if (!session && host === "session" && pathSegments[0]) {
      session = cleanParam(pathSegments[0]);
    } else if (!session && host === "open" && pathSegments[0] && !cwd) {
      session = cleanParam(pathSegments[0]);
    }

    return { cwd, session };
  } catch {
    return null;
  }
}

export function buildTerminalDeepLinkCommand(
  platformHint?: "mac" | "windows" | "linux",
): { command: string; sessionExample: string } {
  const detected: "mac" | "windows" | "linux" =
    platformHint ??
    (typeof navigator !== "undefined" && /win/i.test(navigator.platform || "")
      ? "windows"
      : typeof navigator !== "undefined" && /linux/i.test(navigator.platform || "")
      ? "linux"
      : "mac");

  if (detected === "windows") {
    return {
      command: 'Start-Process "dartbin-pi://open?workspace=$PWD"',
      sessionExample: 'Start-Process "dartbin-pi://open?workspace=$PWD&session=<SESSION_ID>"',
    };
  }
  if (detected === "linux") {
    return {
      command: 'xdg-open "dartbin-pi://open?workspace=$(pwd)"',
      sessionExample: 'xdg-open "dartbin-pi://open?workspace=$(pwd)&session=<SESSION_ID>"',
    };
  }
  return {
    command: 'open "dartbin-pi://open?workspace=$(pwd)"',
    sessionExample: 'open "dartbin-pi://open?workspace=$(pwd)&session=<SESSION_ID>"',
  };
}

/**
 * Connects `dartbin-pi://` deep-link activations from both `window` custom events
 * (`window.eval` bridge), Tauri's event bus, and any cold-start pending deep link.
 */
export function useDartBinDeepLink(
  onNavigate: (target: DartBinDeepLinkTarget) => void,
): void {
  const handlerRef = useRef(onNavigate);
  handlerRef.current = onNavigate;
  const lastHandledKeyRef = useRef<{ key: string; at: number } | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;

    const deliver = (payload: unknown) => {
      const parsed = parseDartBinDeepLink(payload);
      if (!parsed || (!parsed.cwd && !parsed.session)) return;
      const key = `${parsed.cwd ?? ""}\0${parsed.session ?? ""}`;
      const now = Date.now();
      // Deduplicate simultaneous Tauri event + window.eval custom event within 500ms.
      if (
        lastHandledKeyRef.current &&
        lastHandledKeyRef.current.key === key &&
        now - lastHandledKeyRef.current.at < 500
      ) {
        return;
      }
      lastHandledKeyRef.current = { key, at: now };
      handlerRef.current(parsed);
    };

    const onWindowEvent = (event: Event) => {
      deliver((event as CustomEvent<unknown>).detail);
    };
    window.addEventListener(DARTBIN_DEEP_LINK_EVENT, onWindowEvent);

    let unlistenTauri: (() => void) | undefined;
    let cancelled = false;

    if (isTauriDesktop()) {
      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<unknown>(DARTBIN_DEEP_LINK_EVENT, ({ payload }) => {
            deliver(payload);
          }),
        )
        .then((fn) => {
          if (cancelled) fn();
          else unlistenTauri = fn;
        })
        .catch(() => {
          // window.eval custom event bridge still delivers deep links.
        });

      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke<unknown>("take_pending_deep_link"))
        .then((pending) => {
          if (!cancelled && pending) deliver(pending);
        })
        .catch(() => {
          // Older builds without take_pending_deep_link pass initial params via startup URL.
        });
    }

    return () => {
      cancelled = true;
      window.removeEventListener(DARTBIN_DEEP_LINK_EVENT, onWindowEvent);
      unlistenTauri?.();
    };
  }, []);
}
