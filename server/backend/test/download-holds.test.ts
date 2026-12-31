import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { IDLE_RELEASE_MS, IDLE_STEP_MS, downloadHolds } from "../src/download-holds.js";

function folder(context: { onTestFinished: (done: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "quota-"));
  context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const operation of ["release", "import"]) {
  it.concurrent("invalidates stale usage after " + operation, context => {
    const dir = folder(context);
    const a = downloadHolds(dir);
    const b = downloadHolds(dir);
    const add = (id: string, revision: number) => b.reserve("user", id, 42, revision, () => {});
    expect(add("first", 0)).toBe(true);
    const stale = b.revision("user");
    // Another person's changes leave this snapshot usable.
    b.reserve("other", "theirs", 1, b.revision("other"), () => {});
    b.drop("other", "first");
    expect(b.revision("user")).toBe(stale);
    expect(() => b.reserve("user", "second", 8, stale, () => { throw new Error("over limit"); })).toThrow("over limit");
    if (operation === "release") a.drop("user", "first");
    else a.release(["first"]);
    expect(add("second", stale)).toBe(false);
    expect(a.observe(() => "waiting")).toEqual(new Map([["other", 1]]));
    expect(add("second", b.revision("user"))).toBe(true);
  });
}

it("returns held space only after a full day idle in the listings", context => {
  const dir = folder(context);
  const holds = downloadHolds(dir);
  holds.reserve("user", "ticket", 42, 0, () => {});
  let time = 1_000;
  const see = (sighting: "waiting" | "idle" | "counted" | "unknown") => holds.observe(() => sighting, time).get("user") ?? 0;
  const steps = IDLE_RELEASE_MS / IDLE_STEP_MS;
  const idle = (count: number) => {
    for (let step = 0; step < count; step++) {
      time += IDLE_STEP_MS;
      expect(see("idle"), String(step)).toBe(42);
    }
  };
  expect(see("idle")).toBe(42);
  idle(steps - 1);
  // Any sighting starts the wait again.
  expect(see("counted")).toBe(0);
  expect(see("idle")).toBe(42);
  idle(steps - 2);
  // Time around a listing that could not tell does not count, on either side.
  for (let outage = 0; outage < 3; outage++) {
    time += IDLE_STEP_MS;
    expect(see("unknown")).toBe(42);
    time += IDLE_STEP_MS;
    expect(see("idle")).toBe(42);
  }
  // Neither days without any listing nor a clock set back counts as a day idle.
  time += 5 * IDLE_RELEASE_MS;
  expect(see("idle")).toBe(42);
  time -= IDLE_RELEASE_MS;
  expect(see("idle")).toBe(42);
  // Listings seconds apart add up too.
  for (let second = 0; second < IDLE_STEP_MS / 1000; second += 5) {
    expect(see("idle")).toBe(42);
    time += 5_000;
  }
  expect(see("idle")).toBe(0);
  expect(see("waiting")).toBe(0);
});
