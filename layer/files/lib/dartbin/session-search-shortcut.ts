export const OPEN_GLOBAL_SESSION_SEARCH_EVENT = "dartbin:open-global-search";

/**
 * Matches `Cmd+Shift+F` on macOS and `Ctrl+Shift+F` on Windows/Linux.
 * Excludes `Alt` so European AltGr combinations are never intercepted.
 */
export function isGlobalSessionSearchShortcut(event: {
  key: string;
  code?: string | null;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}): boolean {
  if (event.isComposing || event.altKey || !event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (event.metaKey && event.ctrlKey) return false;
  if (event.key.toLowerCase() === "f") return true;
  return event.code === "KeyF";
}

export function requestOpenGlobalSessionSearch(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_GLOBAL_SESSION_SEARCH_EVENT));
}
