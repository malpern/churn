import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { IDLE_RELEASE_MS, IDLE_STEP_MS, downloadHolds, type HoldState, type ImportEvidence } from "../src/download-holds.js";

function folder(context: { onTestFinished: (done: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), "quota-"));
  context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

for (const operation of ["drop", "removal", "import", "partial import"]) {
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
    const evidence: ImportEvidence = { service: "radarr", downloadId: "a", files: [[7, "/7", "2026-01-02T03:04:05Z", 2]] };
    a.importing("first", evidence);
    // Remembering an import, or settling other evidence, changes no usage.
    a.landed([["first", { ...evidence, downloadId: "b" }], ["first", { ...evidence, downloadId: "b" }, 1]]);
    expect(b.revision("user")).toBe(stale);
    if (operation === "drop") a.drop("user", "first");
    else if (operation === "removal") a.release(["first"]);
    else a.landed([operation === "import" ? ["first", evidence] : ["first", evidence, 2]]);
    expect(add("second", stale)).toBe(false);
    expect(a.observe(() => "waiting")).toEqual(new Map([...(operation === "partial import" ? [["user", 40]] as const : []), ["other", 1]]));
    expect(add("second", b.revision("user"))).toBe(true);
  });
}

it.concurrent("a listing that was overtaken changes nothing", context => {
  const holds = downloadHolds(folder(context));
  holds.reserve("user", "ticket", 40, 0, () => {});
  expect(holds.observe(() => ({ state: "counted", size: 90 }), 300, 200)).toEqual(new Map());
  const revision = holds.revision("user");
  // Requested earlier, answered later.
  expect(holds.observe(() => ({ state: "counted", size: 40 }), 400, 100)).toEqual(new Map());
  for (const late of ["duplicate", { state: "idle", size: 40 }] as const) {
    expect(holds.observe(() => late, 400, 100)).toEqual(new Map([["user", 90]]));
  }
  expect(holds.revision("user")).toBe(revision);
  expect(holds.observe(() => "idle", 500, 450)).toEqual(new Map([["user", 90]]));
  // After the clock was set back, listings count again.
  expect(holds.observe(() => ({ state: "waiting", size: 50 }), 20, 10)).toEqual(new Map([["user", 50]]));
});

it("returns held space only after a full day idle in the listings", context => {
  const dir = folder(context);
  const holds = downloadHolds(dir);
  holds.reserve("user", "ticket", 42, 0, () => {});
  let time = 1_000;
  const see = (sighting: HoldState) => holds.observe(() => sighting, time).get("user") ?? 0;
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
