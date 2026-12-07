import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";

import type { AppRoute } from "@/hooks/use-hash-route";

export type AppShortcut = "search" | "refresh";

interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  defaultPrevented: boolean;
  /** True while typing: an input, a text area, a menu or anything editable. */
  typing: boolean;
}

/**
 * The keys the apps share, on the web: / or ⌘K (Ctrl+K) opens Find Something
 * New, as ⌘F does on iPad, and R refreshes, as ⌘R does. Never while typing,
 * so a search for "r" stays a search.
 */
export function appShortcutFor(event: KeyLike): AppShortcut | undefined {
  if (event.defaultPrevented || event.altKey) return undefined;
  const command = event.metaKey || event.ctrlKey;
  if (command && !event.shiftKey && event.key.toLowerCase() === "k") return "search";
  if (event.typing || command) return undefined;
  if (event.key === "/") return "search";
  if (!event.shiftKey && event.key.toLowerCase() === "r") return "refresh";
  return undefined;
}

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.closest("input, textarea, select, [role='menu'], [role='listbox'], [role='dialog']") !== null
  );
}

/** Puts the cursor in Find Something New's search field once it is on screen. */
function focusSearchField(tries = 20): void {
  const field = document.querySelector<HTMLInputElement>("[data-search-field]");
  if (field) {
    field.focus();
    field.select();
  } else if (tries > 0) {
    requestAnimationFrame(() => focusSearchField(tries - 1));
  }
}

export function useAppShortcuts(route: AppRoute): void {
  const queryClient = useQueryClient();
  // The player has its own keys.
  const enabled = route.page !== "play";

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const shortcut = appShortcutFor({
        key: event.key,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        defaultPrevented: event.defaultPrevented,
        typing: isTyping(event.target),
      });
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === "search") {
        if (window.location.hash !== "#/search") window.location.hash = "#/search";
        focusSearchField();
      } else {
        void queryClient.invalidateQueries();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled, queryClient]);
}
