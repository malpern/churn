import { beforeEach, describe, expect, it } from "vitest";

import { dismissSplash, resetSplashForTests } from "./splash";

function fakeSplash() {
  const attributes = new Set<string>();
  const element = {
    removed: false,
    attributes,
    setAttribute: (name: string) => attributes.add(name),
    remove() {
      this.removed = true;
    },
  };
  const doc = {
    getElementById: (id: string) => (id === "churn-splash" && !element.removed ? element : null),
    defaultView: { matchMedia: () => ({ matches: false }) },
  } as unknown as Document;
  return { element, doc };
}

function memoryStorage(seen: boolean) {
  const values = new Map<string, string>(seen ? [["churn.introSeen", "1"]] : []);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

function recordingScheduler() {
  const calls: { ms: number; run: () => void }[] = [];
  return {
    calls,
    schedule: (run: () => void, ms: number) => void calls.push({ ms, run }),
  };
}

describe("dismissSplash", () => {
  beforeEach(() => resetSplashForTests());

  it("lets the intro finish the first time, then fades the splash and removes it", () => {
    const { element, doc } = fakeSplash();
    const storage = memoryStorage(false);
    const timer = recordingScheduler();

    dismissSplash(doc, storage, () => 300, timer.schedule);

    expect(storage.values.get("churn.introSeen")).toBe("1");
    expect(timer.calls[0]?.ms).toBe(900);
    timer.calls[0]?.run();
    expect(element.attributes.has("data-leaving")).toBe(true);
    expect(element.removed).toBe(false);
    timer.calls[1]?.run();
    expect(element.removed).toBe(true);
  });

  it("gets out of the way at once once the intro has been seen", () => {
    const { doc } = fakeSplash();
    const timer = recordingScheduler();

    dismissSplash(doc, memoryStorage(true), () => 300, timer.schedule);

    expect(timer.calls[0]?.ms).toBe(0);
  });

  it("does not wait when the app took longer than the intro", () => {
    const { doc } = fakeSplash();
    const timer = recordingScheduler();

    dismissSplash(doc, memoryStorage(false), () => 5000, timer.schedule);

    expect(timer.calls[0]?.ms).toBe(0);
  });

  it("runs once, and copes without storage or a splash", () => {
    const { doc } = fakeSplash();
    const timer = recordingScheduler();

    dismissSplash(doc, null, () => 0, timer.schedule);
    dismissSplash(doc, null, () => 0, timer.schedule);
    expect(timer.calls).toHaveLength(1);

    resetSplashForTests();
    const empty = { getElementById: () => null } as unknown as Document;
    expect(() => dismissSplash(empty, null, () => 0, timer.schedule)).not.toThrow();
  });
});
