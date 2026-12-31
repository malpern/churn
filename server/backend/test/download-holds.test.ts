import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { IDLE_RELEASE_MS, IDLE_STEP_MS, downloadHolds, type HoldState, type ImportEvidence } from "../src/download-holds.js";

/** For tests in which no time passes. */
const NOW = Date.parse("2026-01-02T03:04:05Z");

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
    const evidence: ImportEvidence = { service: "radarr", downloadId: "a", files: [[7, "/7", "2026-01-02T03:04:05Z", 2], [7, "/7b", "2026-01-02T03:04:05Z", 40]] };
    a.importing("first", evidence);
    // Remembering an import, or settling other evidence, changes no usage.
    a.landed([["first", { ...evidence, downloadId: "b" }, evidence.files], ["first", { ...evidence, service: "sonarr" }, evidence.files], ["first", evidence, []]]);
    expect(b.revision("user")).toBe(stale);
    if (operation === "drop") a.drop("user", "first");
    else if (operation === "removal") a.release(["first"]);
    else a.landed([operation === "import" ? ["first", evidence, evidence.files] : ["first", evidence, evidence.files.slice(0, 1)]]);
    expect(add("second", stale)).toBe(false);
    expect(a.observe(() => "waiting", NOW)).toEqual(new Map([...(operation === "partial import" ? [["user", 40]] as const : []), ["other", 1]]));
    expect(add("second", b.revision("user"))).toBe(true);
  });
}

it.concurrent("a listing that was overtaken changes nothing", context => {
  const holds = downloadHolds(folder(context));
  holds.reserve("user", "ticket", 40, 0, () => {});
  expect(holds.observe(() => ({ state: "counted", size: 90 }), 300, 200)).toEqual(new Map());
  const revision = holds.revision("user");
  // Requested earlier, answered later: its reader counts only 40 of the 90.
  expect(holds.observe(() => ({ state: "counted", size: 40 }), 400, 100)).toEqual(new Map([["user", 50]]));
  expect(holds.observe(() => ({ state: "idle", size: 40 }), 400, 100)).toEqual(new Map([["user", 90]]));
  expect(holds.revision("user")).toBe(revision);
  expect(holds.observe(() => "idle", 500, 450)).toEqual(new Map([["user", 90]]));
  // After the clock was set back, listings count again.
  expect(holds.observe(() => ({ state: "waiting", size: 50 }), 20, 10)).toEqual(new Map([["user", 50]]));
});

it.concurrent("the larger size stands when two listings were asked for at once", context => {
  const holds = downloadHolds(folder(context));
  holds.reserve("user", "ticket", 40, 0, () => {});
  holds.observe(() => ({ state: "counted", size: 90 }), 300, 200);
  expect(holds.observe(() => ({ state: "counted", size: 40 }), 300, 200)).toEqual(new Map([["user", 50]]));
  expect(holds.observe(() => "idle", 400, 350)).toEqual(new Map([["user", 90]]));
});

it.concurrent("two requests on one torrent become one hold, for good", context => {
  const dir = folder(context);
  const holds = downloadHolds(dir);
  let time = 0;
  holds.reserve("user", "old", 40, 0, () => {});
  for (; time < IDLE_RELEASE_MS; time += IDLE_STEP_MS) holds.observe(() => "idle", time);
  holds.reserve("user", "new", 50, holds.revision("user"), () => {});
  holds.reserve("other", "third", 40, 0, () => {});
  const all = (left: number) => new Map([["user", left], ["other", 40]]);
  expect(holds.observe(() => "unknown", time)).toEqual(new Map([["user", 90], ["other", 40]]));
  // The first was almost overdue by itself. Each person needs the space.
  expect(holds.observe(() => ({ state: "idle", torrent: "a" }), time)).toEqual(all(50));
  // The torrent is gone, also after a restart.
  time += IDLE_STEP_MS;
  expect(downloadHolds(dir).observe(() => "idle", time)).toEqual(all(50));
  // It counts while it carries either tag.
  expect(holds.observe(ticket => ticket === "new" ? { state: "counted", size: 60 } : "idle", time)).toEqual(new Map([["other", 40]]));
  // One request got nothing after all; the other still needs the space.
  holds.drop("user", "old");
  expect(holds.observe(() => "idle", time)).toEqual(all(60));
  holds.release(["new"]);
  expect(holds.observe(() => "idle", time)).toEqual(new Map([["other", 40]]));
});

it.concurrent("a refused later request leaves the hold it joined", context => {
  const holds = downloadHolds(folder(context));
  for (const [index, ticket] of ["a", "b", "c"].entries()) holds.reserve("user", ticket, 40, index, () => {});
  holds.observe(() => ({ state: "waiting", torrent: "a" }), NOW);
  holds.drop("other", "a");
  for (const ticket of ["b", "a"]) {
    holds.drop("user", ticket);
    expect(holds.observe(() => "idle", NOW)).toEqual(new Map([["user", 40]]));
  }
  holds.drop("user", "c");
  expect(holds.observe(() => "idle", NOW)).toEqual(new Map());
});

it.concurrent("a joined hold knows what either import knew", context => {
  const holds = downloadHolds(folder(context));
  const [early, late] = ["2026-01-02T03:04:05.000Z", "2026-01-02T03:05:05.000Z"] as const;
  const evidence = (...files: ImportEvidence["files"]): ImportEvidence => ({ service: "sonarr", downloadId: "a", files });
  for (const [index, ticket] of ["old", "new"].entries()) holds.reserve("user", ticket, 100, index, () => {});
  holds.importing("old", evidence([1, "/1", late], [2, "/2", late, 30]));
  const part = evidence([1, "/1", early, 30], [3, "/3", early, 40]);
  holds.importing("new", part);
  holds.landed([["new", part, part.files.slice(0, 1)]]);
  expect(holds.observe(() => ({ state: "waiting", torrent: "a" }), 300)).toEqual(new Map([["user", 70]]));
  const [ticket, joined] = holds.imports()[0]!;
  expect(ticket).toBe("old");
  expect(joined.files.map(([id, , since, size, landed]) => [id, since, size, Boolean(landed)]).sort())
    .toEqual([[1, early, 30, true], [2, late, 30, false], [3, early, 40, false]]);
  // A retry under the later ticket reaches the same hold.
  holds.importing("new", evidence([4, "/4", late, 10]));
  expect(holds.imports()).toHaveLength(1);
  expect(holds.imports()[0]![1].files).toHaveLength(4);
});

it.concurrent("a joined hold adds up what landed and what is still to come of both", context => {
  const holds = downloadHolds(folder(context));
  const since = "2026-01-02T03:04:05.000Z";
  const part = (...files: [number, number][]): ImportEvidence => ({ service: "sonarr", downloadId: "a", files: files.map(([id, size]) => [id, `/${id}`, since, size]) });
  const parts = { old: part([1, 30], [2, 25]), new: part([3, 40], [4, 25]) };
  for (const [index, [ticket, evidence]] of Object.entries(parts).entries()) {
    holds.reserve("user", ticket, 80, holds.revision("user"), () => {});
    holds.importing(ticket, evidence);
    holds.landed([[ticket, evidence, evidence.files.slice(0, 1)]]);
    expect(holds.imports()).toHaveLength(index + 1);
  }
  // Of 125 bytes, 30 and 40 landed. Twice 25 is to come, and there are extras.
  expect(holds.observe(() => ({ state: "waiting", torrent: "a", size: 125 }), NOW).get("user")).toBe(55);
});

it.concurrent("a joined hold covers both parts when the queue gives no size", context => {
  const holds = downloadHolds(folder(context));
  for (const id of [1, 2]) {
    holds.reserve("user", `ticket-${id}`, 40, holds.revision("user"), () => {});
    holds.importing(`ticket-${id}`, { service: "sonarr", downloadId: "a", files: [[id, `/${id}`, "2026-01-02T03:04:05.000Z", 40]] });
  }
  expect(holds.observe(() => ({ state: "waiting", torrent: "a" }), NOW).get("user")).toBe(80);
});

for (const order of [["bare", "own"], ["own", "bare"]]) it.concurrent("credit of a joined request says nothing about an import: " + order.join(), context => {
  const holds = downloadHolds(folder(context));
  for (const ticket of order) holds.reserve("user", ticket, 80, holds.revision("user"), () => {});
  expect(holds.credit("bare", "copy", new Map([["/a", 80]]), NOW)).toBe(true);
  // The size of its file is not known.
  holds.importing("own", { service: "radarr", downloadId: "a", files: [[1, "/a", "2026-01-02T03:04:05.000Z"]] });
  for (const asked of [NOW, NOW + 1]) expect(holds.observe(() => ({ state: "waiting", torrent: "a" }), asked).get("user")).toBe(80);
});

it.concurrent("what landed of one download says nothing about another", context => {
  const holds = downloadHolds(folder(context));
  const evidence = (downloadId: string): ImportEvidence => ({ service: "sonarr", downloadId, files: [1, 2].map(id => [id, `/${id}`, "2026-01-02T03:04:05.000Z", 20]) });
  holds.reserve("user", "ticket", 40, 0, () => {});
  holds.importing("ticket", evidence("a"));
  holds.landed([["ticket", evidence("a"), evidence("a").files.slice(0, 1)]]);
  expect(holds.observe(() => "waiting", NOW).get("user")).toBe(20);
  holds.importing("ticket", evidence("b"));
  expect(holds.observe(() => "waiting", NOW + 1).get("user")).toBe(40);
  holds.landed([["ticket", evidence("b"), evidence("b").files.slice(0, 1)]]);
  expect(holds.observe(() => "waiting", NOW + 2).get("user")).toBe(20);
});

it.concurrent("an overtaken listing joins no requests", context => {
  const holds = downloadHolds(folder(context));
  holds.reserve("user", "first", 40, 0, () => {});
  holds.reserve("user", "second", 40, holds.revision("user"), () => {});
  const listing = (torrent: (ticket: string) => string) => (ticket: string) => ({ state: "waiting", torrent: torrent(ticket) }) as const;
  expect(holds.observe(listing(ticket => ticket), 2, 2).get("user")).toBe(80);
  expect(holds.observe(listing(() => "same"), 3, 1).get("user")).toBe(80);
  expect(holds.observe(listing(ticket => ticket), 4, 4).get("user")).toBe(80);
  expect(holds.observe(listing(() => "same"), 5, 5).get("user")).toBe(40);
});

it.concurrent("a torrent that seeds after all landed writes nothing", context => {
  const dir = folder(context);
  const holds = downloadHolds(dir);
  const evidence: ImportEvidence = { service: "radarr", downloadId: "a", files: [[7, "/7", "2026-01-02T03:04:05.000Z", 40]] };
  holds.reserve("user", "ticket", 40, 0, () => {});
  holds.importing("ticket", evidence);
  holds.landed([["ticket", evidence, evidence.files]]);
  const added = NOW - 1000;
  const see = (asked: number, state: HoldState = "idle") => holds.observe(() => ({ state, torrent: "a", added, size: 40 }), asked);
  see(NOW);
  // SQLite counts its commits to the file here.
  const commits = () => readFileSync(path.join(dir, "download-holds.sqlite")).readUInt32BE(24);
  const before = commits();
  for (let poll = 1; poll <= 20; poll++) expect(see(NOW + poll * 5_000)).toEqual(new Map());
  expect(commits()).toBe(before);
  // Added again it counts in full, also when an older listing is answered late.
  const again = NOW + 200_000;
  expect(holds.observe(() => ({ state: "waiting", torrent: "a", added: again, size: 40 }), again + 2, again + 1).get("user")).toBe(40);
  expect(holds.observe(() => ({ state: "idle", torrent: "a", added, size: 40 }), again + 3, again - 1).get("user")).toBe(40);
});

it.concurrent("a refused check leaves the listing unrecorded", context => {
  const holds = downloadHolds(folder(context));
  holds.reserve("user", "ticket", 40, 0, () => {});
  const seen: number[] = [];
  expect(() => holds.observe(() => ({ state: "waiting", size: 90 }), 2, 1, now => { seen.push(now); throw new Error("moved"); })).toThrow("moved");
  expect(seen).toEqual([holds.generation()]);
  expect(holds.observe(() => "waiting", 2, 1)).toEqual(new Map([["user", 40]]));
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
