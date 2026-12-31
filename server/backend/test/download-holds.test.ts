import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ABSENT_RELEASE_MS, downloadHolds } from "../src/download-holds.js";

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
    else a.landed("first");
    expect(add("second", stale)).toBe(false);
    expect(a.observe(() => "present")).toEqual(new Map([["other", 1]]));
    expect(add("second", b.revision("user"))).toBe(true);
  });
}

it.concurrent("returns held space only after a full day out of every listing", context => {
  const dir = folder(context);
  downloadHolds(dir).reserve("user", "ticket", 42, 0, () => {});
  const see = (sighting: "present" | "absent" | "counted", at: number) =>
    downloadHolds(dir).observe(() => sighting, at).get("user") ?? 0;
  const day = ABSENT_RELEASE_MS;
  expect(see("absent", 1_000)).toBe(42);
  expect(see("absent", 1_000 + day - 1)).toBe(42);
  // Any sighting starts the wait again.
  expect(see("counted", 1_000 + day)).toBe(0);
  expect(see("absent", 1_001 + day)).toBe(42);
  expect(see("absent", 1_000 + 2 * day)).toBe(42);
  expect(see("absent", 1_001 + 2 * day)).toBe(0);
  expect(see("present", 1_002 + 2 * day)).toBe(0);
});
