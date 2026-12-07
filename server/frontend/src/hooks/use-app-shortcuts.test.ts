import { describe, expect, it } from "vitest";

import { appShortcutFor } from "./use-app-shortcuts";

const press = (key: string, extra: Partial<Parameters<typeof appShortcutFor>[0]> = {}) =>
  appShortcutFor({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    typing: false,
    ...extra,
  });

describe("app shortcuts", () => {
  it("opens search with / and with ⌘K or Ctrl+K", () => {
    expect(press("/")).toBe("search");
    expect(press("k", { metaKey: true })).toBe("search");
    expect(press("K", { ctrlKey: true })).toBe("search");
  });

  it("refreshes with R", () => {
    expect(press("r")).toBe("refresh");
    expect(press("R")).toBe("refresh");
  });

  it("leaves typing alone, except ⌘K", () => {
    expect(press("/", { typing: true })).toBeUndefined();
    expect(press("r", { typing: true })).toBeUndefined();
    expect(press("k", { metaKey: true, typing: true })).toBe("search");
  });

  it("leaves the browser's own shortcuts alone", () => {
    expect(press("r", { metaKey: true })).toBeUndefined();
    expect(press("r", { ctrlKey: true })).toBeUndefined();
    expect(press("r", { shiftKey: true })).toBeUndefined();
    expect(press("k", { metaKey: true, shiftKey: true })).toBeUndefined();
    expect(press("/", { altKey: true })).toBeUndefined();
    expect(press("r", { defaultPrevented: true })).toBeUndefined();
  });
});
