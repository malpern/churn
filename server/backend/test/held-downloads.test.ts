import { createRequire } from "node:module";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { importState } from "./import-state.js";
import type { AuthUser, ProfileRecord } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { DIRECT_IMPORTED_TAG, grabTorrentDirect, mediaOwnerTag, observeDownloads, removeTorrents, requestTickets, returnSpace } from "../src/direct-grab.js";
import { createDirectImporter, DEFAULT_IMPORT_RETRY_MS, DEFAULT_IMPORT_TIMEOUT_MS, DIRECT_IMPORT_MAX_ATTEMPTS, settleImports, settleJoined, type DirectImporter, type DirectImporterDeps } from "../src/direct-import.js";
import { createDiskShareService, type UsageSources } from "../src/disk-shares.js";
import { type ImportEvidence, downloadHolds, hasHolds, IDLE_RELEASE_MS, IDLE_STEP_MS } from "../src/download-holds.js";
import { UpstreamError } from "../src/errors.js";
import { fetchWithTimeout } from "../src/http.js";
import { createLibraryScanWatcher } from "../src/library-scan.js";
import { claimMediaAttribution, createMediaAttributionStore } from "../src/media-attribution.js";
import { isActiveTorrent } from "../src/qbittorrent-activity.js";
import type { ServarrHistoryRecord } from "../src/upstream/servarr.js";
import type { QbittorrentAddTorrentInput, QbittorrentTorrent, QbittorrentTorrentFile } from "../src/upstream/qbittorrent.js";

// All tests here start at once, so the time of each includes that of the others.
vi.setConfig({ testTimeout: 30_000 });

/** For tests in which no time passes. */
const NOW = Date.parse("2026-01-02T03:04:05Z");

const HASH = "a".repeat(40);
const active = { progress: 0.5, state: "downloading" };
const user: AuthUser = { id: "alex", name: "alex", isAdmin: false };

/** A 100-byte share over fake services, read through the production usage snapshot. */
function household(context: { onTestFinished: (done: () => void) => void }, share: { enabled?: boolean; diskFails?: boolean; users?: string[] } = {}) {
  const dir = importState(context);
  const service = { url: "http://arr.test", apiKey: "key" };
  const config = {
    requestTimeoutMs: 500, stateDir: dir,
    services: { sonarr: service, radarr: service },
    qbittorrent: { url: "http://q.test", apiKey: "key" },
  } as unknown as AppConfig;
  const attribution = createMediaAttributionStore({ stateDir: dir });
  // The one clock of this household. Only a test moves it.
  const time = { now: Date.parse("2026-01-02T03:04:05Z") };
  const world = { queue: [] as QbittorrentTorrent[], librarySize: 0, offline: false, untaggable: false, tags: [] as string[], duringSnapshot: () => {} };
  const scans: unknown[] = [];
  const library = { file: 4 as number | undefined, status: "started", landed: [] as ServarrHistoryRecord[], offline: [] as string[], duringHistory: () => {},
    files: [{ name: "Dune.mkv", size: 80 }] as QbittorrentTorrentFile[],
    fileIds: undefined as UsageSources["fileIds"] | undefined, wait: (() => new Promise(() => {})) as UsageSources["wait"] };
  // Typed in full, so a new upstream call cannot reach the network from here.
  const sources: UsageSources = {
    disk: async () => {
      world.duringSnapshot();
      if (share.diskFails) throw new Error("offline");
      return { diskSpace: [{ path: "/data", totalSpace: 100, freeSpace: 100 }], rootFolders: [{ path: "/data/media", accessible: true }] };
    },
    series: async () => [],
    movies: async () => [{ id: 7, tmdbId: 70, title: "Dune", statistics: { sizeOnDisk: world.librarySize } }],
    torrents: async () => {
      if (world.offline) throw new Error("offline");
      return world.queue;
    },
    history: async service => {
      library.duringHistory();
      if (library.offline.includes(service)) throw new Error("offline");
      return library.landed;
    },
    files: async () => { if (library.offline.includes("files")) throw new Error("offline"); return library.files; },
    fileIds: async target => library.fileIds?.(target) ?? new Map([[7, library.file]]),
    now: () => time.now,
    wait: (ms, signal) => library.wait(ms, signal),
    scan: async (service, command) => { scans.push([service, command]); },
  };
  const quota = createDiskShareService({
    config, attribution, onWarning: () => {},
    profiles: () => [user.id, ...share.users ?? []].map(id => ({ id, name: id, jellyfinUserId: id }) as ProfileRecord),
    sources,
  });
  const addTags = async (_: unknown, tags: string[]) => {
    if (world.untaggable) throw new Error("offline");
    world.tags.push(...tags);
  };
  const removeTags = async (_: unknown, tags: string[]) => { world.tags = world.tags.filter(tag => !tags.includes(tag)); };
  /** `listed` puts the torrent in the queue as soon as it is added. */
  const grab = async (add: (input: QbittorrentAddTorrentInput) => void = () => {}, listed = false, release: { title?: string; infoHash?: string } = {}) => {
    await quota.setEnabled(share.enabled ?? true);
    // The movie route records who asked for a title nobody owned.
    await claimMediaAttribution(attribution, { kind: "movie", tmdbId: 70 }, { id: user.id, name: user.name });
    return grabTorrentDirect(config, { size: 80, downloadUrl: "https://q.test/file", ...release },
      { kind: "movie", arrId: 7, title: "Dune", libraryPath: "/data/media/movies/Dune" },
      { actor: user, quota, client: {
        getTorrents: async () => listed && world.tags.length ? [row(active)] : world.queue, getDefaultSavePath: async () => "/data",
        ensureCategory: async () => {}, addTags,
        addTorrent: async input => {
          world.tags = input.tags ?? [];
          add(input);
          return { added: 1, pending: 0, failed: 0, torrentIds: [] };
        },
      } });
  };
  const row = (fields: Partial<QbittorrentTorrent> = {}): QbittorrentTorrent => ({
    hash: HASH, category: "churn-movies", name: "Dune", size: 80, progress: 1, state: "stalledUP", save_path: "/data/churn-movies",
    content_path: "/data/churn-movies/Dune.mkv", tags: world.tags.join(","), ...fields,
  });
  /** What the person is told they use, after one production snapshot. */
  const used = async () => (await quota.summary(user)).usedBytes;
  /** The reported room is exactly what the next download may take. */
  const agrees = async (code = "disk_share_exceeded") => {
    const { remainingBytes } = await quota.summary(user);
    const [admin] = (await quota.adminSummary()).users;
    expect(admin!.usedBytes).toBe(100 - remainingBytes!);
    await expect(quota.reserve(user, remainingBytes! + 1, "too-big")).rejects.toMatchObject({ code });
    if (!remainingBytes) return;
    await expect(quota.reserve(user, remainingBytes, "fits")).resolves.toBe(true);
    quota.release(user.id, remainingBytes, "fits");
  };
  const ticket = () => requestTickets(row())[0]!;
  /** An importer over a fake arr. A new one is what a restart leaves. */
  const importer = (log: string[] = [], history = sources.history) => {
    const deps: DirectImporterDeps = {
      fileNames: async () => ["Dune.mkv"],
      preview: async () => [{ path: "/data/churn-movies/Dune.mkv", size: world.queue[0]?.size ?? 80, movie: { id: 7 } }],
      start: async () => ({ id: 1, status: "queued" }),
      command: async () => ({ id: 1, status: library.status }),
      fileIds: async () => new Map([[7, library.file]]),
      history, addTags, removeTags,
    };
    return createDirectImporter(config, { now: () => time.now, log: message => log.push(message), deps });
  };
  const land = () => {
    library.file = 9;
    library.status = "completed";
    library.landed = [{ eventType: "downloadFolderImported", movieId: 7, data: { droppedPath: "/data/churn-movies/Dune.mkv", size: String(world.queue[0]?.size ?? 80) }, date: new Date(time.now).toISOString() }];
    world.librarySize = 80;
  };
  const poll = async (importer: DirectImporter) => { const { size = 80 } = world.queue[0] ?? {}; await importer.poll([row({ size })]); world.queue = [row({ size })]; };
  const deleteTitle = () => { library.file = undefined; world.librarySize = 0; };
  /** Another writer holds the database past the busy timeout. */
  const lock = () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(path.join(dir, "download-holds.sqlite"));
    db.exec("BEGIN IMMEDIATE");
    return () => { db.exec("ROLLBACK"); db.close(); };
  };
  /** Regular listings of the current queue for this long. */
  const idleFor = (ms: number) => {
    for (const end = time.now + ms; time.now < end;) {
      time.now += IDLE_STEP_MS;
      observeDownloads(dir, world.queue, isActiveTorrent, time.now);
    }
  };
  return { agrees, attribution, idleFor, config, deleteTitle, dir, grab, importer, land, library, lock, poll, quota, row, scans, ticket, time, used, world };
}

// Tests that hold the thread, by waiting for a lock or writing a day of listings, run
// alone: beside others they would use up the others' time limits.
const lostAnswer = () => { throw new UpstreamError("qbittorrent", "unreachable", "no answer"); };

it.concurrent("counts a download once from the request until the import lands", async context => {
  const home = household(context);
  const importer = home.importer();
  await home.grab(undefined, true);
  const stages: [string, () => unknown][] = [
    ["not listed", () => {}],
    ["active", () => { home.world.queue = [home.row(active)]; }],
    ["finished", () => { home.world.queue = [home.row()]; }],
    ["import sent", () => home.poll(importer)],
    ["still importing", () => home.poll(importer)],
  ];
  for (const [stage, enter] of stages) {
    await enter();
    expect(await home.used(), stage).toBe(80);
    await home.agrees();
  }
  expect(home.scans).toEqual([["radarr", { name: "RescanMovie", movieId: 7 }]]);
  // The library shows it before the importer's next poll.
  home.land();
  expect(await home.used()).toBe(80);
  await home.agrees();
  await home.poll(importer);
  expect(await home.used()).toBe(80);
  // Deleting the title at once frees the share, though the torrent still seeds.
  home.deleteTitle();
  expect(await home.used()).toBe(0);
});

for (const size of [10, 95]) it.concurrent(`charges the real size of a torrent once it is known: ${size}`, async context => {
  const home = household(context);
  const importer = home.importer();
  await home.grab(undefined, true);
  expect(await home.used()).toBe(80);
  for (const enter of [
    () => { home.world.queue = [home.row({ ...active, size })]; },
    () => { home.world.queue = [home.row({ size })]; },
    () => home.poll(importer),
    () => { home.land(); home.world.librarySize = size; },
  ]) {
    await enter();
    home.time.now += 1;
    expect(await home.used()).toBe(size);
    await home.agrees();
  }
});

for (const size of [10, 95]) it.concurrent(`charges the real size of a torrent first seen when it had finished: ${size}`, async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row({ size })];
  expect(await home.used()).toBe(size);
  await home.agrees();
});

it.concurrent("needs the space of one torrent once when two requests ended up on it", async context => {
  const home = household(context);
  await home.grab();
  const first = home.world.tags;
  // The second was sent before the first was listed.
  downloadHolds(home.dir).reserve(user.id, "churn-request-second", 80, downloadHolds(home.dir).revision(user.id), () => {});
  downloadHolds(home.dir).reserve("sam", "churn-request-third", 80, 0, () => {});
  const row = home.row({ tags: [...first, "churn-request-second", "churn-request-third"].join() });
  // Another person's request is not settled by a torrent that is not theirs.
  expect(observeDownloads(home.dir, [row], isActiveTorrent, home.time.now)).toEqual(new Map([[user.id, 80], ["sam", 80]]));
  expect(await removeTorrents(home.dir, { removeTorrent: async () => {} }, [row], true)).toBe(1);
  expect(observeDownloads(home.dir, [], isActiveTorrent, home.time.now)).toEqual(new Map());
});

it.concurrent("a request that joins a torrent after its import landed holds nothing", async context => {
  const home = household(context);
  const importer = home.importer();
  const holds = downloadHolds(home.dir);
  let added_on = home.time.now / 1000;
  await home.grab(undefined, true);
  await home.poll(importer);
  home.land();
  expect(await home.used()).toBe(80);
  const join = (ticket: string) => {
    home.time.now += 1000;
    holds.reserve(user.id, ticket, 80, holds.revision(user.id), () => {});
    home.world.queue = [home.row({ added_on, tags: [...home.world.tags, ticket].join(",") })];
  };
  join("churn-request-late");
  expect(await home.used()).toBe(80);
  await home.agrees();
  // Deleted and added again: the same torrent is new. Its mark is set before its
  // import is sent, and can be there the first time it is listed.
  home.deleteTitle();
  added_on = home.time.now / 1000 + 1;
  join("churn-request-again");
  expect(await home.used()).toBe(80);
});

/** For lookups that all answer. */
const never = () => new Promise(() => {});

it.concurrent("a joined request is credited file by file, as each import shows up", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  holds.reserve(user.id, "churn-request-late", 100, 0, () => {});
  // Two releases of one series are in the same folder. The other one has file x.
  const pack = { hash: HASH, added_on: NOW / 1000, save_path: "/tv", content_path: "/tv/pack", size: 100, progress: 1, state: "stalledUP",
    tags: `churn-direct,churn-series-5,${mediaOwnerTag(user.id)},churn-request-late,${DIRECT_IMPORTED_TAG}` };
  const files = async () => [["a", 30], ["b", 40], ["c", 30]].map(([name, size]) => ({ name: `pack/${name}`, size: Number(size) }));
  const file = (episodeId: number, name: string, size: number, downloadId?: string) => ({ eventType: "downloadFolderImported", seriesId: 5, episodeId,
    ...(downloadId ? { downloadId } : {}), date: new Date(NOW).toISOString(), data: { droppedPath: `/tv/pack/${name}`, size: String(size) } });
  const left = () => observeDownloads(dir, [pack], isActiveTorrent, NOW).get(user.id) ?? 0;
  for (const [records, bytes] of [
    [[file(8, "x", 30), file(1, "a", 31)], 100],
    // One file holds two episodes. Answers can each show another part.
    [[file(1, "a", 30), file(2, "a", 30)], 70], [[file(3, "b", 40)], 30], [[file(1, "a", 30)], 30],
    [[file(4, "c", 30, HASH)], 0],
  ] as const) {
    await settleJoined(dir, [pack], NOW, async () => [...records], files, never);
    expect(left()).toBe(bytes);
  }
  // An import of its own adds to that, and room counted before it is gone.
  const before = holds.revision(user.id);
  holds.importing("churn-request-late", { service: "sonarr", downloadId: HASH, files: [[9, "/tv/pack/d", new Date(NOW).toISOString(), 30]] });
  expect(holds.reserve(user.id, "stale", 1, before, () => {})).toBe(false);
  expect(left()).toBe(30);
});

it.concurrent("slow file lists hold up nobody else", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const torrents = Array.from({ length: 20 }, (_, index) => {
    const owner = index === 19 ? "sam" : user.id;
    holds.reserve(owner, `churn-request-${index}`, 10, holds.revision(owner), () => {});
    return { hash: String(index).padStart(40, "a"), added_on: NOW / 1000, save_path: "/movies", size: 10, progress: 1, state: "stalledUP",
      tags: `churn-movie-${index + 1},${mediaOwnerTag(owner)},churn-request-${index},${DIRECT_IMPORTED_TAG}` };
  });
  const records = torrents.map((_, index) => ({ eventType: "downloadFolderImported", movieId: index + 1,
    date: new Date(NOW).toISOString(), data: { droppedPath: `/movies/${index}`, size: "10" } }));
  let expire = () => {};
  const unsettled = await settleJoined(dir, torrents, NOW, async () => records, async hash => {
    // The last one never answers. The time is up once the others have.
    if (hash === torrents[19]!.hash) await new Promise(() => setImmediate(expire));
    return [{ name: String(torrents.findIndex(torrent => torrent.hash === hash)), size: 10 }];
  }, () => new Promise<void>(resolve => { expire = resolve; }));
  expect(unsettled).toEqual(new Set(["sam"]));
  expect(observeDownloads(dir, torrents, isActiveTorrent, NOW)).toEqual(new Map([["sam", 10]]));
});

it.concurrent("a retry that finds more than was reserved holds all of it", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const attempt = (...files: [number, number][]) => holds.importing("pack", { service: "sonarr", downloadId: HASH,
    files: files.map(([id, size]) => [id, `/${id}`, since, size]) });
  // The queue still lists the size it had before.
  let now = NOW;
  const held = () => holds.observe(() => ({ state: "waiting", torrent: HASH, size: 80 }), now += 1).get(user.id);
  holds.reserve(user.id, "pack", 80, 0, () => {});
  attempt([1, 60], [2, 20]);
  await settleImports(dir, async () => [{ eventType: "downloadFolderImported", downloadId: HASH, episodeId: 1, date: since }]);
  expect(held()).toBe(20);
  const before = holds.revision(user.id);
  attempt([3, 70]);
  expect(holds.reserve(user.id, "stale", 1, before, () => {})).toBe(false);
  expect(held()).toBe(90);
  expect(held()).toBe(90);
  // The library counts 60 and the queue 80 of the 150 that it needs.
  expect(holds.observe(() => ({ state: "counted", torrent: HASH, size: 80 }), now += 1).get(user.id)).toBe(10);
});

it.concurrent("an answer about a copy that was replaced credits nothing", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  holds.reserve(user.id, "churn-request-late", 80, 0, () => {});
  const tags = `churn-movie-7,${mediaOwnerTag(user.id)},churn-request-late`;
  const copy = (added_on: number, imported: boolean) => ({ hash: HASH, added_on, save_path: "/movies", size: 80, progress: 1, state: "stalledUP",
    tags: imported ? `${tags},${DIRECT_IMPORTED_TAG}` : tags });
  const landed = [{ eventType: "downloadFolderImported", movieId: 7, downloadId: HASH, date: new Date(NOW).toISOString(), data: { droppedPath: "/movies/a", size: "80" } }];
  const left = (row: QbittorrentTorrent, at: number) => observeDownloads(dir, [row], isActiveTorrent, at).get(user.id) ?? 0;
  const [old, again] = [NOW / 1000, NOW / 1000 + 60];
  // The queue is listed again, with the new copy, before the history answers.
  expect(await settleJoined(dir, [copy(old, true)], NOW, async () => {
    expect(left(copy(again, false), NOW + 1)).toBe(80);
    return landed;
  }, async () => [], never)).toEqual(new Set([user.id]));
  expect(left(copy(again, true), NOW + 2)).toBe(80);
  // Nothing marks the change when the new copy is first seen with its import sent.
  expect(await settleJoined(dir, [copy(old, true)], NOW + 3, async () => landed, async () => [], never)).toEqual(new Set());
  expect(left(copy(old, true), NOW + 3)).toBe(0);
  // Not even when the history cannot be read.
  expect(await settleJoined(dir, [copy(old, true)], NOW + 4, async () => { throw new Error("offline"); }, async () => [], never)).toEqual(new Set([user.id]));
  expect(left(copy(old, true), NOW + 4)).toBe(0);
  expect(await settleJoined(dir, [copy(again, true)], NOW + 5, async () => { throw new Error("offline"); }, async () => [], never)).toEqual(new Set([user.id]));
  expect(left(copy(again, true), NOW + 5)).toBe(80);
  await settleJoined(dir, [copy(again, true)], NOW + 6, async () => landed, async () => [], never);
  expect(left(copy(again, true), NOW + 6)).toBe(80);
});

for (const deleted of [false, true]) it.concurrent("a torrent that downloads again after a part landed is charged in full, deleted from the library: " + deleted, async context => {
  const home = household(context);
  await home.grab(undefined, true);
  const since = new Date(home.time.now).toISOString();
  downloadHolds(home.dir).importing(home.ticket(), { service: "radarr", downloadId: HASH, title: 7, before: [[7, home.library.file!]],
    files: [[7, "/a", since, 30], [7, "/b", since, 50]] });
  home.library.landed = [{ eventType: "downloadFolderImported", movieId: 7, downloadId: HASH, date: since, data: { droppedPath: "/a", size: "30" } }];
  home.world.librarySize = 30;
  home.world.queue = [home.row()];
  expect(await home.used()).toBe(80);
  await home.agrees();
  if (deleted) home.deleteTitle();
  home.time.now += 1;
  home.world.queue = [home.row(active)];
  // Nobody can tell whether the library still has the part that landed.
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable", nearLimit: false });
  expect((await home.quota.adminSummary()).users[0]).toMatchObject({ nearLimit: false });
  await expect(home.quota.reserve(user, 21, "too-big")).rejects.toMatchObject({ code: "disk_share_busy" });
});

it.concurrent("a copy of a torrent that was added again brings everything again", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  const holds = downloadHolds(home.dir);
  const since = new Date(home.time.now).toISOString();
  const parts = (at: string): ImportEvidence["files"] => [[7, "/a", at, 30], [7, "/b", at, 50]];
  const landed = (date: string, droppedPath: string, size: number) => ({ eventType: "downloadFolderImported", movieId: 7, downloadId: HASH, date, data: { droppedPath, size: String(size) } });
  const send = (at: string) => holds.importing(home.ticket(), { service: "radarr", downloadId: HASH, title: 7, before: [[7, home.library.file!]], files: parts(at) });
  let added_on = home.time.now / 1000;
  send(since);
  home.library.landed = [landed(since, "/a", 30)];
  home.world.librarySize = 30;
  home.world.queue = [home.row({ added_on })];
  expect(await home.used()).toBe(80);
  // Deleted, and added again under the same tags.
  home.deleteTitle();
  added_on += 60;
  for (const fields of [active, {}, {}]) {
    home.time.now += 100_000;
    home.world.queue = [home.row({ added_on, ...fields })];
    expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
    await home.agrees();
  }
  const again = new Date(home.time.now).toISOString();
  send(again);
  expect(await home.used()).toBe(80);
  home.library.landed.push(landed(again, "/a", 30), landed(again, "/b", 50));
  home.world.librarySize = 80;
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
});

it.concurrent("what the last copy brought in settles nothing of the next one", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  const since = new Date(home.time.now).toISOString();
  downloadHolds(home.dir).importing(home.ticket(), { service: "radarr", downloadId: HASH, title: 7, before: [[7, null]], files: [[7, "/a", since, 80]] });
  // The history answers for the old copy when the new one is first listed.
  home.library.landed = [{ eventType: "downloadFolderImported", movieId: 7, downloadId: HASH, date: since, data: { droppedPath: "/a", size: "80" } }];
  home.deleteTitle();
  for (const fields of [active, {}]) {
    home.time.now += 100_000;
    home.world.queue = [home.row({ added_on: NOW / 1000 + 60, ...fields })];
    expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
    await home.agrees();
  }
});

it.concurrent("an impossible added time changes nothing", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  holds.reserve(user.id, "churn-request-odd", 80, 0, () => {});
  holds.importing("churn-request-odd", { service: "radarr", downloadId: HASH, files: [[7, "/a", new Date(NOW).toISOString(), 80]] });
  const row = { hash: HASH, size: 80, progress: 1, state: "stalledUP", tags: `churn-import,churn-request-odd,${mediaOwnerTag(user.id)}` };
  for (const added_on of [1e300, Infinity, -1, NaN]) {
    expect(observeDownloads(dir, [{ ...row, added_on }], isActiveTorrent, NOW)).toEqual(new Map([[user.id, 80]]));
  }
});

it.concurrent("an answer settles nothing that was asked for otherwise meanwhile", async context => {
  const since = "2026-01-02T03:04:05.000Z";
  const record = { eventType: "downloadFolderImported", downloadId: HASH, episodeId: 1, date: since };
  for (const meanwhile of [
    // The record names no path, so it could be about either file of the episode.
    (holds: ReturnType<typeof downloadHolds>) => holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[1, "/b", since, 10]] }),
    // The torrent was added again.
    (holds: ReturnType<typeof downloadHolds>) => holds.observe(() => ({ state: "waiting", torrent: HASH, added: Date.parse(since) + 1000 }), NOW),
  ]) {
    const dir = importState(context);
    const holds = downloadHolds(dir);
    holds.reserve(user.id, "pack", 50, 0, () => {});
    holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[1, "/a", since, 40], [2, "/c", since, 10]] });
    await settleImports(dir, async () => { meanwhile(holds); return [record]; });
    expect(holds.imports()[0]![1].files.some(file => file[4])).toBe(false);
  }
});

it.concurrent("a file with two episodes needs its space once", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  holds.reserve(user.id, "pack", 70, 0, () => {});
  holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[1, "/a", since, 30], [2, "/a", since, 30], [3, "/b", since, 40]] });
  const records: ServarrHistoryRecord[] = [];
  let now = NOW;
  for (const [episodeId, left] of [[1, 40], [2, 40], [3, 0]] as const) {
    records.push({ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since });
    await settleImports(dir, async () => records);
    expect(holds.observe(() => ({ state: "waiting", torrent: HASH, size: 70 }), now += 1).get(user.id) ?? 0).toBe(left);
  }
});

it.concurrent("adds up files that separate history answers show", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const files: ImportEvidence["files"] = [[1, "/1", since, 30], [2, "/2", since, 30], [3, "/3", since, 40]];
  const evidence: ImportEvidence = { service: "sonarr", downloadId: HASH, files };
  holds.reserve(user.id, "pack", 100, 0, () => {});
  holds.importing("pack", evidence);
  for (const [episodeId, left] of [[1, 70], [2, 40], [2, 40], [3, 0]] as const) {
    await settleImports(dir, async () => [{ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since }]);
    expect(holds.observe(() => "waiting", NOW).get(user.id) ?? 0).toBe(left);
    // Another attempt forgets nothing.
    holds.importing("pack", evidence);
  }
});

it.concurrent("asks to try again while a landed file may not be in the history yet", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.agrees();
  await home.poll(home.importer());
  // An older file of the title is no sign of this import.
  home.world.librarySize = 15;
  expect(await home.used()).toBe(95);
  await expect(home.quota.reserve(user, 20, "more")).rejects.toMatchObject({ code: "disk_share_exceeded" });
  home.library.file = 9;
  home.world.librarySize = 80;
  const more = () => home.quota.reserve(user, 20, "more");
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  expect(await home.quota.adminSummary()).toMatchObject({ state: "unavailable" });
  await expect(more()).rejects.toMatchObject({ code: "disk_share_busy" });
  // The history never says so. Nobody can tell until the hold idles out.
  home.idleFor(DEFAULT_IMPORT_TIMEOUT_MS);
  await expect(more()).rejects.toMatchObject({ code: "disk_share_busy" });
  home.idleFor(IDLE_RELEASE_MS);
  expect(await home.used()).toBe(80);
  await expect(more()).resolves.toBe(true);
});

it.concurrent("keeps the space of a finished download for as long as its import is to come", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  home.idleFor(3 * IDLE_RELEASE_MS);
  expect(await home.used()).toBe(80);
  await home.agrees();
  await home.poll(home.importer());
  home.land();
  expect(await home.used()).toBe(80);
});

it.concurrent("keeps the space of an import that starts when the wait is almost over", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  home.idleFor(IDLE_RELEASE_MS - IDLE_STEP_MS);
  await home.poll(home.importer());
  home.idleFor(3 * IDLE_STEP_MS);
  expect(await home.used()).toBe(80);
});

it.concurrent("two history readings at once add up", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const files: ImportEvidence["files"] = [[1, "/1", since, 30], [2, "/2", since, 30], [3, "/3", since, 40]];
  holds.reserve(user.id, "pack", 100, 0, () => {});
  holds.importing("pack", { service: "sonarr", downloadId: HASH, files });
  const read = (episodeId: number, wait: Promise<void>) => settleImports(dir, async () => {
    await wait;
    return [{ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since }];
  });
  let release = () => {};
  const slow = read(1, new Promise(resolve => { release = resolve; }));
  await read(2, Promise.resolve());
  release();
  await slow;
  await settleImports(dir, async () => []);
  expect(holds.observe(() => "waiting", NOW)).toEqual(new Map([[user.id, 40]]));
});

it.concurrent("one import settles two downloads of the same file, past malformed records", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  for (const [index, downloadId] of [HASH, "b".repeat(40), "c".repeat(40)].entries()) {
    holds.reserve(user.id, downloadId, 10, index, () => {});
    holds.importing(downloadId, { service: "radarr", downloadId, files: [[7, index === 2 ? "/other" : "/same", since, 10]] });
  }
  const record = { eventType: "downloadFolderImported", movieId: 7, date: since, data: { droppedPath: "/same", size: "10" } };
  await settleImports(dir, async () => [null, { ...record, downloadId: 5, data: {} }, record] as never);
  expect(holds.imports().map(([ticket]) => ticket)).toEqual(["c".repeat(40)]);
});

it.concurrent("a retry that finds more files after the first ones landed holds the rest again", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const attempt = (ticket: string, id: number, size: number) => holds.importing(ticket, { service: "sonarr", downloadId: HASH, files: [[id, `/${id}`, since, size]] });
  for (const [index, ticket] of ["pack", "twin"].entries()) holds.reserve(user.id, ticket, 100, index, () => {});
  // Someone else waits for the same torrent all along.
  holds.reserve("sam", "other", 100, 0, () => {});
  const held = (sent = true) => holds.observe(() => ({ state: "waiting", torrent: HASH, sent }), NOW).get(user.id) ?? 0;
  expect(held(false)).toBe(100);
  attempt("pack", 1, 30);
  const land = (episodeId: number) => settleImports(dir, async () => [{ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since }]);
  await land(1);
  // The mark is taken back for the retry. The same file again needs nothing, nor does a stranger's request.
  expect(held(false)).toBe(0);
  attempt("twin", 1, 30);
  attempt("stranger", 2, 70);
  expect(held()).toBe(0);
  for (const ticket of ["pack", "twin"]) attempt(ticket, 2, 70);
  expect(held()).toBe(70);
  await land(2);
  expect(held()).toBe(0);
  // What it turns out to need can be more than was reserved.
  attempt("twin", 3, 50);
  expect(held()).toBe(50);
});

it.concurrent("an import settles only the download it came from when a path was reused", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  for (const [index, size] of [10, 40, undefined].entries()) {
    holds.reserve(user.id, `request-${index}`, 50, index, () => {});
    holds.importing(`request-${index}`, { service: "radarr", downloadId: String(index).repeat(40), files: [[7, "/same", since, size]] });
  }
  const record = { eventType: "downloadFolderImported", movieId: 7, date: since };
  const left = async (data: { droppedPath: string; size?: string }) => {
    await settleImports(dir, async () => [{ ...record, data }]);
    return holds.imports().map(([ticket]) => ticket);
  };
  expect(await left({ droppedPath: "/same" })).toHaveLength(3);
  // The same record is read again on every later check.
  for (let again = 0; again < 3; again++) expect(await left({ droppedPath: "/same", size: "10" })).toEqual(["request-1", "request-2"]);
  for (let again = 0; again < 3; again++) expect(await left({ droppedPath: "/same", size: "40" })).toEqual(["request-2"]);
});

it.concurrent("a request on a torrent that was imported before any records needs only what the library lacks", async context => {
  const home = household(context);
  await home.quota.setEnabled(true);
  await claimMediaAttribution(home.attribution, { kind: "movie", tmdbId: 70 }, { id: user.id, name: user.name });
  const holds = downloadHolds(home.dir);
  holds.reserve(user.id, "churn-request-late", 80, 0, () => {});
  const added_on = home.time.now / 1000 - 3600;
  const tags = `churn-direct,churn-import,churn-movie-7,${mediaOwnerTag(user.id)},churn-request-late`;
  home.world.queue = [home.row({ added_on, content_path: "/data/churn-movies/Dune", tags: `${tags},${DIRECT_IMPORTED_TAG}` })];
  home.world.librarySize = 75;
  const record = (fields: Partial<ServarrHistoryRecord> = {}, data = {}) => ({ eventType: "downloadFolderImported", movieId: 7,
    date: new Date(home.time.now - 60_000).toISOString(), data: { droppedPath: "/data/churn-movies/Dune/a.mkv", size: "75", ...data }, ...fields });
  // None of these is this torrent, or says how much came from it.
  for (const other of [record({ movieId: 8 }), record({ downloadId: "b".repeat(40) }), record({}, { droppedPath: "/data/churn-movies/Dune 2/a.mkv" }),
    record({ date: new Date(home.time.now - 7_200_000).toISOString() }), record({}, { size: undefined }), record({ eventType: "grabbed" })]) {
    home.library.landed = [other];
    expect(await home.used()).toBe(155);
  }
  home.library.files = [{ name: "Dune/a.mkv", size: 75 }, { name: "Dune/a.nfo", size: 5 }];
  home.library.landed = [record(), record({ downloadId: HASH.toUpperCase() })];
  for (const service of ["radarr", "files"]) {
    home.library.offline = [service];
    home.library.landed = service === "files" ? [record()] : home.library.landed;
    expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  }
  home.library.offline = [];
  // It may be in the library, but the record does not say how much, or which file.
  for (const [vague, used] of [[record({ downloadId: HASH }, { droppedPath: undefined })], [record({}, { droppedPath: undefined })],
    [record({}, { size: undefined })], [record({ downloadId: HASH }, { droppedPath: "/elsewhere/a.mkv", size: undefined })]].map(records => [records, 155] as const)) {
    home.library.landed = vague;
    expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable", usedBytes: used });
    await expect(home.quota.reserve(user, 10, "too-big")).rejects.toMatchObject({ code: "disk_share_busy" });
  }
  // The torrent's own list has the size of a file that the record names.
  home.library.landed = [record({ downloadId: HASH }, { size: undefined })];
  // Five bytes of extras are not in the library.
  expect(await home.used()).toBe(80);
  await home.agrees();
  // Deleted and added again: its import is ahead.
  home.library.landed = [];
  home.deleteTitle();
  home.world.queue = [home.row({ tags })];
  expect(await home.used()).toBe(80);
});

it.concurrent("a retry during the check keeps what landed and what is still to come", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const attempt = (id: number) => holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[id, `/${id}`, since, 10]] });
  holds.reserve(user.id, "pack", 20, 0, () => {});
  attempt(1);
  const unsettled = await settleImports(dir, async () => {
    attempt(2);
    return [{ eventType: "downloadFolderImported", downloadId: HASH, episodeId: 1, date: since }];
  });
  expect(unsettled).toEqual(new Set());
  expect(holds.observe(() => "waiting", NOW)).toEqual(new Map([[user.id, 10]]));
});

it.concurrent("gives back the space of each file as it lands", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  const at = new Date(home.time.now).toISOString();
  const holds = downloadHolds(home.dir);
  const pack = "/data/churn-tv/pack";
  // One file holds two episodes. Together with extras the torrent has 80 bytes.
  const files = (sized: boolean) => ([[1, "/a", 30], [2, "/a", 30], [3, "/b", 40]] as const)
    .map(([id, name, size]): [number, string, string, number?] => [id, pack + name, at, sized ? size : undefined]);
  const episode = (id: number, name: string): ServarrHistoryRecord =>
    ({ eventType: "downloadFolderImported", downloadId: HASH, episodeId: id, date: at, data: { droppedPath: pack + name } });
  home.world.queue = [home.row()];
  holds.importing(home.ticket(), { service: "sonarr", downloadId: HASH, files: files(false) });
  home.library.landed = [episode(1, "/a"), episode(2, "/a")];
  home.world.librarySize = 30;
  // Without a size, nobody can tell how much is counted twice.
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  await expect(home.quota.reserve(user, 15, "during")).rejects.toMatchObject({ code: "disk_share_busy" });
  // The next attempt knows the sizes.
  holds.importing(home.ticket(), { service: "sonarr", downloadId: HASH, files: files(true) });
  for (let again = 0; again < 2; again++) {
    expect(await home.used()).toBe(80);
    await home.agrees("disk_share_busy");
  }
  home.library.landed.push(episode(3, "/b"));
  home.world.librarySize = 70;
  expect(await home.used()).toBe(70);
  await home.agrees();
});

it.concurrent("keeps the later of two history readings that finish out of order", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  holds.reserve(user.id, "pack", 100, 0, () => {});
  holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[1, "/1", since, 30], [2, "/2", since, 40], [3, "/3", since, 30]] });
  const records = [1, 2].map(episodeId => ({ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since }));
  let answer = (_: ServarrHistoryRecord[]) => {};
  const older = settleImports(dir, () => new Promise(resolve => { answer = resolve; }));
  await settleImports(dir, async () => records);
  answer(records.slice(0, 1));
  await older;
  expect(holds.observe(() => "waiting", NOW)).toEqual(new Map([[user.id, 30]]));
});

it.concurrent("tells torrents apart by whichever hash is usable", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const rows = ["a", "b"].map((letter, index) => {
    holds.reserve(user.id, `churn-request-${letter}`, 40, index, () => {});
    return { hash: "0".repeat(40), infohash_v1: letter.repeat(40), size: 40, tags: `churn-request-${letter},${mediaOwnerTag(user.id)}` };
  });
  expect(observeDownloads(dir, rows, () => false, NOW)).toEqual(new Map([[user.id, 80]]));
});

for (const moment of ["before the library is read", "after it"]) it.concurrent("counts an import once that lands " + moment, async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(home.importer());
  const land = () => {
    home.world.duringSnapshot = home.library.duringHistory = () => {};
    home.land();
  };
  if (moment === "after it") home.library.duringHistory = land;
  else home.world.duringSnapshot = land;
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
  await home.agrees();
});

it("reads the usage again when the holds were locked or changed meanwhile", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(home.importer());
  home.land();
  const unlock = home.lock();
  home.world.duringSnapshot = () => { home.world.duringSnapshot = () => {}; unlock(); };
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
  // With no quiet moment at all, it says so.
  const holds = downloadHolds(home.dir);
  let added = 0;
  home.world.duringSnapshot = () => { holds.reserve("sam", `t${added}`, 1, added++, () => {}); };
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  expect(added).toBe(3);
});

it.concurrent("a request on somebody else's download waits out its time", async context => {
  const home = household(context);
  await home.grab();
  home.world.queue = [home.row({ ...active, tags: `${home.ticket()},${mediaOwnerTag("other")}` })];
  expect(await home.used()).toBe(80);
  home.idleFor(IDLE_RELEASE_MS);
  expect(await home.used()).toBe(0);
});

it.concurrent("a request on a download that was marked before its import was sent keeps its space", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  // Churn stopped between the mark and the import, so nobody knows if it was sent.
  home.world.queue = [home.row({ tags: [...home.world.tags, DIRECT_IMPORTED_TAG].join() })];
  home.idleFor(IDLE_RELEASE_MS / 2);
  expect(await home.used()).toBe(80);
});

it.concurrent("many slow imports are looked up together, and only for so long", async context => {
  const home = household(context, { users: ["sam"] });
  await home.quota.setEnabled(true);
  for (const id of [user.id, "sam"]) await home.quota.setUserLimit(id, 1000);
  const holds = downloadHolds(home.dir);
  const asked: number[][] = [];
  // Twelve of title 1 and twelve titles of their own, of which one never answers.
  for (let index = 1; index <= 24; index++) {
    const owner = index === 24 ? "sam" : user.id;
    holds.reserve(owner, `pack-${index}`, 1, holds.revision(owner), () => {});
    holds.importing(`pack-${index}`, { service: "sonarr", downloadId: String(index).padStart(40, "a"), title: index <= 12 ? 1 : index,
      files: [[index, `/${index}`, new Date(home.time.now).toISOString(), 1]] });
  }
  home.library.fileIds = async ({ arrId, episodeIds }) => {
    asked.push(episodeIds);
    // The time is up once everything else has been answered.
    if (arrId === 24) await new Promise(() => setImmediate(expire));
    return new Map(episodeIds.map(id => [id, undefined]));
  };
  let expire = () => {};
  const limits: number[] = [];
  home.library.wait = ms => new Promise<void>(resolve => { limits.push(ms); expire = resolve; });
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 23 });
  expect(limits).toEqual([500]);
  expect(asked).toHaveLength(13);
  expect(asked[0]).toHaveLength(12);
  expect(await home.quota.summary({ id: "sam", name: "sam", isAdmin: false })).toMatchObject({ state: "unavailable" });
});

it.concurrent("one person's unsettled import leaves everyone else's usage exact", async context => {
  const home = household(context, { users: ["sam"] });
  const sam: AuthUser = { id: "sam", name: "sam", isAdmin: false };
  await home.quota.setEnabled(true);
  for (const { id } of [user, sam]) await home.quota.setUserLimit(id, 100);
  const holds = downloadHolds(home.dir);
  holds.reserve(sam.id, "theirs", 30, 0, () => {});
  holds.importing("theirs", { service: "sonarr", downloadId: HASH, files: [[1, "/1", new Date(home.time.now).toISOString(), 30]] });
  home.library.offline = ["sonarr"];
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 0 });
  await expect(home.quota.reserve(user, 101, "over")).rejects.toMatchObject({ code: "disk_share_exceeded" });
  expect(await home.quota.summary(sam)).toMatchObject({ state: "unavailable" });
  await expect(home.quota.reserve(sam, 71, "over")).rejects.toMatchObject({ code: "disk_share_busy" });
  expect(await home.quota.adminSummary()).toMatchObject({ state: "unavailable" });
});

it.concurrent("only an active torrent with the right owner, ticket, hash and size stands in for its hold", async context => {
  const home = household(context);
  await home.grab();
  const owner = mediaOwnerTag(user.id);
  // Rows this person owns add their own size; the hold stays beside them.
  for (const [mismatch, bytes] of [
    [{ tags: owner }, 160], [{ hash: "" }, 160], [{ hash: "0".repeat(40) }, 160],
    [{ tags: home.ticket() }, 80], [{ tags: `${home.ticket()},${mediaOwnerTag("other")}` }, 80],
    [{ size: 0 }, 80], [{ size: undefined }, 80],
  ] as const) {
    home.world.queue = [home.row({ ...active, ...mismatch })];
    expect(await home.used(), JSON.stringify(mismatch)).toBe(bytes);
  }
});

it.concurrent("recognises an import that landed while churn was restarting", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(home.importer());
  const restarted = home.importer();
  await home.poll(restarted);
  expect(await home.used()).toBe(80);
  home.land();
  await home.poll(restarted);
  expect(await home.used()).toBe(80);
});

it("settles a landed import again after the write failed", async context => {
  const home = household(context);
  const log: string[] = [];
  const importer = home.importer(log);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(importer);
  home.land();
  const unlock = home.lock();
  await home.poll(importer);
  unlock();
  expect(log.join()).toContain("could not settle held space yet");
  // It still landed, even if the file is deleted before the next try.
  home.deleteTitle();
  await home.poll(importer);
  expect(await home.used()).toBe(0);
});

it("sends no import that it could not recognise afterwards", async context => {
  const home = household(context);
  const importer = home.importer();
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  const unlock = home.lock();
  // However long that lasts, the download itself has not failed.
  for (let poll = 0; poll <= DIRECT_IMPORT_MAX_ATTEMPTS; poll++) {
    await home.poll(importer);
    home.time.now += DEFAULT_IMPORT_RETRY_MS;
  }
  unlock();
  expect(home.world.tags).not.toContain("churn-imported");
  expect(home.world.tags).not.toContain("churn-import-failed");
  await home.poll(importer);
  expect(home.world.tags).toContain("churn-imported");
  home.land();
  expect(await home.used()).toBe(80);
  await home.agrees();
});

it.concurrent("settles a download whose files arrived over several attempts", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const at = (minute: number) => `2026-01-02T03:0${minute}:00.000Z`;
  const records: ServarrHistoryRecord[] = [];
  const attempt = (minute: number, ...files: [number, string][]) => holds.importing("pack", {
    service: "sonarr", downloadId: HASH, files: files.map(([id, path]) => [id, path, at(minute)]),
  });
  const settled = async (episodeId: number, minute: number, droppedPath?: string) => {
    records.push({ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: at(minute), ...(droppedPath ? { data: { droppedPath } } : {}) });
    const requests: string[] = [];
    await settleImports(dir, async (_, since) => { requests.push(since); return records; });
    expect(requests).toEqual([at(1)]);
    return !holds.observe(() => "waiting", NOW).size;
  };
  holds.reserve(user.id, "pack", 10, 0, () => {});
  attempt(1, [1, "/a"], [2, "/b"], [2, "/b2"]);
  expect(await settled(1, 1)).toBe(false);
  // Later attempts ask for one of these again, and for a file not seen before.
  attempt(3, [1, "/a"], [2, "/b"], [2, "/b2"]);
  attempt(5, [3, "/c"]);
  expect(await settled(2, 4, "/b")).toBe(false);
  // Two files were expected for episode 2, so a record must say which one it is.
  expect(await settled(2, 4)).toBe(false);
  expect(await settled(3, 6)).toBe(false);
  expect(await settled(2, 6, "/b2")).toBe(true);
});

it("a failed settlement never counts a landed import twice", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  const importer = home.importer();
  await home.poll(importer);
  home.land();
  const unlock = home.lock();
  await home.poll(importer);
  unlock();
  expect(await home.used()).toBe(80);
  await home.agrees();
});

it.concurrent("does not present a total while it cannot tell whether an import landed", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(home.importer());
  home.land();
  home.library.offline = ["radarr"];
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable", detail: "Could not check which downloads were imported" });
  // Limits still apply, counting the space that may have been returned already.
  await expect(home.quota.reserve(user, 1, "during")).rejects.toMatchObject({ code: "disk_share_busy" });
  home.deleteTitle();
  await expect(home.quota.reserve(user, 21, "over")).rejects.toMatchObject({ code: "disk_share_busy" });
  await expect(home.quota.reserve(user, 20, "fits")).resolves.toBe(true);
  home.quota.release(user.id, 20, "fits");
  home.land();
  home.library.offline = [];
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
});

it.concurrent("keeps the space when another attempt starts while the history is read", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const attempt = (id: number) => holds.importing("pack", { service: "sonarr", downloadId: HASH, files: [[id, `/${id}`, since]] });
  holds.reserve(user.id, "pack", 10, 0, () => {});
  attempt(1);
  const records = [1, 2].map(episodeId => ({ eventType: "downloadFolderImported", downloadId: HASH, episodeId, date: since }));
  await settleImports(dir, async () => { attempt(2); return records.slice(0, 1); });
  expect(holds.observe(() => "waiting", NOW)).toEqual(new Map([[user.id, 10]]));
  await settleImports(dir, async () => records);
  expect(holds.observe(() => "waiting", NOW)).toEqual(new Map());
});

for (const [name, run] of [
  ["whose result was missed during a restart", async home => { await home.poll(home.importer()); }],
  ["that failed for good", async home => {
    const importer = home.importer();
    home.library.status = "failed";
    // One poll sends an attempt and the next one sees it fail.
    for (let poll = 0; poll < 2 * DIRECT_IMPORT_MAX_ATTEMPTS; poll++) {
      expect(await home.used()).toBe(80);
      await home.poll(importer);
      home.time.now += DEFAULT_IMPORT_RETRY_MS;
    }
    expect(home.world.tags).toContain("churn-import-failed");
  }],
] as [string, (home: ReturnType<typeof household>) => Promise<void>][]) it("returns the space of an import " + name + " after a day", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await run(home);
  expect(await home.used()).toBe(80);
  home.idleFor(IDLE_RELEASE_MS / 2);
  expect(await home.used()).toBe(80);
  home.idleFor(IDLE_RELEASE_MS / 2 + IDLE_STEP_MS);
  expect(await home.used()).toBe(0);
});

it.concurrent("returns the space of a download once qBittorrent removed it", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  const rows = [home.row(active), home.row(active), { name: "no hash", tags: home.world.tags.join() }];
  home.world.queue = [];
  const calls: unknown[] = [];
  const refuse = { removeTorrent: async () => { throw new Error("offline"); } };
  expect(await removeTorrents(home.dir, refuse, rows, true)).toBe(0);
  expect(await home.used()).toBe(80);
  const client = { removeTorrent: async (...call: unknown[]) => { calls.push(call); } };
  expect(await removeTorrents(home.dir, client, rows, true)).toBe(1);
  expect(calls).toEqual([[HASH, true]]);
  expect(await home.used()).toBe(0);
});

it("shows usage as unavailable, and allows nothing, while the holds cannot be read", async context => {
  const home = household(context);
  await home.grab();
  const unlock = home.lock();
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  await expect(home.quota.reserve(user, 1, "during")).rejects.toMatchObject({ statusCode: 409, code: "disk_share_busy" });
  unlock();
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
});

it.concurrent("does no settlement work for torrents that only seed", async context => {
  const home = household(context);
  await home.grab();
  downloadHolds(home.dir).drop(user.id, home.ticket());
  let reads = 0;
  const importer = home.importer([], async () => { reads++; return []; });
  await importer.poll(Array.from({ length: 200 }, (_, index) => home.row({
    hash: index.toString(16).padStart(40, "a"), tags: `churn-direct,churn-import,churn-imported,churn-movie-7,churn-request-${index}`,
  })));
  expect(reads).toBe(0);
});

it.concurrent("reads each listed torrent once, however many holds there are", async context => {
  const { dir } = household(context);
  const holds = downloadHolds(dir);
  let reads = 0;
  const rows = Array.from({ length: 2_000 }, (_, index) => ({
    hash: HASH, size: 1, get tags() { reads++; return `churn-request-${index},${mediaOwnerTag(user.id)}`; },
  }));
  for (let index = 0; index < 100; index++) {
    holds.reserve(user.id, `churn-request-${index * 40}`, 1, index, () => {});
  }
  // Half of the holds are listed as active; the rest are nowhere.
  expect(observeDownloads(dir, rows, () => true, NOW)).toEqual(new Map([[user.id, 50]]));
  expect(reads).toBeLessThanOrEqual(3 * rows.length);
});

it("starts the day of an unanswered add without anyone checking their share", async context => {
  const home = household(context);
  await expect(home.grab(lostAnswer)).rejects.toThrow();
  let listing: () => QbittorrentTorrent[] = () => [];
  const service = { apiKey: "key", url: "http://arr.test" };
  const watcher = createLibraryScanWatcher({ ...home.config, services: { sonarr: service, radarr: service, jellyfin: service } } as AppConfig, {
    now: () => home.time.now, getTorrents: async () => listing(), getImports: async () => [], refresh: async () => {},
    resolve: async () => [], resolveDirect: async () => false, recategorize: async () => [], importer: { poll: async () => {} },
  });
  const pollFor = async (ms: number) => {
    for (const end = home.time.now + ms; home.time.now < end;) {
      await watcher.pollOnce();
      home.time.now += IDLE_STEP_MS;
    }
  };
  await pollFor(IDLE_RELEASE_MS - IDLE_STEP_MS);
  // Unreadable listings do not count, even around single readable ones.
  let polls = 0;
  listing = () => {
    if (polls++ % 2) return [];
    throw new Error("offline");
  };
  await pollFor(IDLE_RELEASE_MS);
  home.world.offline = true;
  expect(await home.used()).toBe(80);
  home.world.offline = false;
  listing = () => [];
  expect(downloadHolds(home.dir).revision(user.id)).toBe(1);
  await pollFor(3 * IDLE_STEP_MS);
  expect(await home.used()).toBe(0);
});

it.concurrent("settles only the download that the history names, once every file of it arrived", async context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  const since = "2026-01-02T03:04:05.000Z";
  const other = "b".repeat(40);
  const source = (id: number, name = "pack") => `/data/churn-tv/${name}/${id}.mkv`;
  for (const [ticket, service, downloadId, files] of [
    ["season", "sonarr", HASH, [[11, source(11)], [12, source(12)]]], ["same episode", "sonarr", other, [[11, source(11, "other")]]],
    ["movie", "radarr", HASH, [[11, source(11)]]], ["nothing expected", "sonarr", HASH, []],
  ] as const) {
    holds.reserve(user.id, ticket, 10, holds.revision(user.id), () => {});
    holds.importing(ticket, { service, downloadId, files: files.map(([id, path]) => [id, path, since, 5]) });
  }
  const requests: unknown[] = [];
  const records: ServarrHistoryRecord[] = [];
  const settled = async (add: Partial<ServarrHistoryRecord> = {}) => {
    records.push({ eventType: "downloadFolderImported", downloadId: HASH.toUpperCase(), date: since, ...add });
    requests.length = 0;
    await settleImports(dir, async (service, from) => {
      requests.push([service, from]);
      if (service === "radarr") throw new Error("offline");
      return records;
    });
    return 40 - holds.observe(() => "waiting", NOW).get(user.id)!;
  };
  expect(await settled({ episodeId: 11 })).toBe(5);
  expect(requests).toEqual([["sonarr", since], ["radarr", since]]);
  // None of these is this download bringing in episode 12 after it was sent.
  expect(await settled({ episodeId: 12, date: "2026-01-02T03:04:04Z" })).toBe(5);
  expect(await settled({ episodeId: 12, eventType: "grabbed" })).toBe(5);
  expect(await settled({ episodeId: 12, downloadId: undefined })).toBe(5);
  expect(await settled({ episodeId: 12, downloadId: "c".repeat(40) })).toBe(5);
  expect(await settled({ episodeId: 12, data: { droppedPath: source(12, "other") } })).toBe(5);
  expect(await settled({ episodeId: 12 })).toBe(10);
  // The other release of episode 11 waits for its own import.
  // The arr did not start this download, so only the path names it.
  expect(await settled({ episodeId: 11, downloadId: undefined, data: { droppedPath: source(11, "other"), size: "5" } })).toBe(20);
});

for (const [name, error] of [
  ["refused connection", new UpstreamError("qbittorrent", "unreachable", "down", undefined, true)],
  ["explicit rejection", new UpstreamError("qbittorrent", "http", "rejected")],
  ["bad key", new UpstreamError("qbittorrent", "unauthorized", "key", 403)],
  ["bad torrent", new UpstreamError("qbittorrent", "http", "invalid", 415)],
] as const) it.concurrent("returns the space at once after a " + name, async context => {
  const home = household(context);
  await expect(home.grab(() => { throw error; })).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  expect(await home.used()).toBe(0);
});

for (const [name, found, held, untaggable] of [
  ["the same torrent", {}, 80, false],
  ["the same torrent when it could not be tagged", {}, 80, true],
  ["the same torrent of someone else", { tags: mediaOwnerTag("other") }, 0, false],
  ["one that only has the same title", { hash: "b".repeat(40) }, 80, false],
] as [string, Partial<QbittorrentTorrent>, number, boolean][]) it.concurrent(`a lost answer to a duplicate request holds ${held} bytes beside ${name}`, async context => {
  const home = household(context);
  const title = "Dune Part Two 2024 1080p";
  await expect(home.grab(() => {
    // Someone added it in between, without a request of ours.
    home.world.tags = found.tags ? [found.tags] : [];
    home.world.queue = [home.row({ ...active, name: title, ...found })];
    home.world.untaggable = untaggable;
    lostAnswer();
  }, false, { title, infoHash: HASH })).resolves.toMatchObject({ alreadyDownloading: true });
  const attached = held > 0 && !untaggable && !found.hash;
  // Its size may not be known yet, and it may be finished before it is imported.
  for (const [fields, counted] of [[{ ...active, size: 0 }, false], [active, attached], [{}, false]] as const) {
    const listed = home.row({ ...found, tags: home.world.tags.join(), ...fields });
    const outside = observeDownloads(home.dir, [listed], isActiveTorrent, home.time.now += 1).get(user.id) ?? 0;
    expect(outside, JSON.stringify(fields)).toBe(counted ? 0 : held);
  }
});

for (const status of [404, 408, 429, 499, 502]) it.concurrent("keeps the space after an error that proves no refusal: " + status, async context => {
  const home = household(context);
  await expect(home.grab(() => { throw new UpstreamError("qbittorrent", "http", "from a proxy", status); })).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  expect(await home.used()).toBe(80);
});

it.concurrent("a refused duplicate leaves no request on the torrent that is there", async context => {
  const home = household(context);
  await expect(home.grab(() => {
    home.world.tags = [];
    home.world.queue = [home.row(active)];
    throw new UpstreamError("qbittorrent", "http", "conflict", 409);
  }, false, { infoHash: HASH })).resolves.toMatchObject({ alreadyDownloading: true });
  expect(home.world.tags).toContain(mediaOwnerTag(user.id));
  expect(home.world.tags.join()).not.toContain("churn-request-");
  expect(observeDownloads(home.dir, [], isActiveTorrent, home.time.now)).toEqual(new Map());
});

it.concurrent("a lost answer keeps its hold until the torrent shows up late", async context => {
  const home = household(context);
  await expect(home.grab(lostAnswer)).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  for (const queue of [[], [home.row(active)]]) {
    home.world.queue = queue;
    expect(await home.used()).toBe(80);
    await home.agrees();
  }
});

it("a lost answer that never becomes a torrent is returned after a day of listings", async context => {
  const home = household(context);
  await expect(home.grab(lostAnswer)).rejects.toThrow();
  expect(await home.used()).toBe(80);
  // Someone else's odd row does not get in the way.
  home.world.queue = [{ hash: "b".repeat(40) }];
  home.idleFor(IDLE_RELEASE_MS + IDLE_STEP_MS);
  expect(await home.used()).toBe(0);
});

for (const share of [{ enabled: false }, { diskFails: true }]) it.concurrent("adds no request tag with " + JSON.stringify(share), async context => {
  const home = household(context, share);
  await home.grab();
  expect(home.world.tags).toContain(mediaOwnerTag(user.id));
  expect(home.world.tags.some(tag => tag.startsWith("churn-request-"))).toBe(false);
});

// Error shapes captured from Node 26's own fetch, except the connect timeout.
const connect = (code: string, syscall?: string) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });
for (const [name, cause, undelivered] of [
  ["refused", connect("ECONNREFUSED", "connect"), true],
  ["refused on every address", Object.assign(new AggregateError([connect("ECONNREFUSED", "connect"), connect("ECONNREFUSED", "connect")]), { code: "ECONNREFUSED" }), true],
  ["unknown host", connect("ENOTFOUND", "getaddrinfo"), true],
  ["connect timeout", connect("UND_ERR_CONNECT_TIMEOUT"), true],
  ["reset after sending", connect("UND_ERR_SOCKET"), false],
  ["reset while reading", connect("ECONNRESET", "read"), false],
  ["mixed attempts", new AggregateError([connect("ECONNREFUSED", "connect"), connect("ECONNRESET", "read")]), false],
  ["no cause", undefined, false],
] as const) it.concurrent("knows whether a request was sent: " + name, async () => {
  await expect(fetchWithTimeout("qbittorrent", "http://q.test/", { method: "POST" }, 500,
    async () => { throw new TypeError("fetch failed", { cause }); })).rejects.toMatchObject({ kind: "unreachable", undelivered });
});

it.concurrent("a timed-out request may have been delivered", async () => {
  await expect(fetchWithTimeout("qbittorrent", "http://q.test/", { method: "POST" }, 500,
    async () => { throw new DOMException("late", "TimeoutError"); })).rejects.toMatchObject({ undelivered: false });
});

/** A history record for the torrent itself. */
const imported = (at: number, source: string, size: number): ServarrHistoryRecord =>
  ({ eventType: "downloadFolderImported", movieId: 7, downloadId: HASH, date: new Date(at).toISOString(), data: { droppedPath: source, size: String(size) } });

for (const again of ["resumed", "added again"]) it.concurrent("remembers what landed while its torrent is listed: " + again, async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row({ added_on: NOW / 1000 })];
  await home.poll(home.importer());
  home.world.queue = [home.row({ added_on: NOW / 1000 })];
  home.land();
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
  // Seeding never ends it.
  home.idleFor(IDLE_RELEASE_MS + IDLE_STEP_MS);
  expect(await home.used()).toBe(80);
  if (again === "resumed") {
    // The library and the queue both count it.
    home.world.queue = [home.row({ added_on: NOW / 1000, ...active })];
    expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
    await expect(home.quota.reserve(user, 1, "more")).rejects.toMatchObject({ code: "disk_share_busy" });
    return;
  }
  home.deleteTitle();
  home.world.tags = home.world.tags.filter(tag => tag !== DIRECT_IMPORTED_TAG);
  home.world.queue = [home.row({ added_on: home.time.now / 1000 + 1 })];
  expect(await home.used()).toBe(80);
  await home.agrees();
});

it.concurrent("a joined request keeps its credit through a failed attempt and its retry", async context => {
  const home = household(context);
  await home.quota.setEnabled(true);
  await claimMediaAttribution(home.attribution, { kind: "movie", tmdbId: 70 }, { id: user.id, name: user.name });
  const holds = downloadHolds(home.dir);
  holds.reserve(user.id, "churn-request-late", 80, 0, () => {});
  const since = NOW - 60_000;
  const list = (...tags: string[]) => {
    home.time.now += 1000;
    home.world.queue = [home.row({ added_on: since / 1000, tags: ["churn-direct", "churn-import", "churn-movie-7", mediaOwnerTag(user.id), "churn-request-late", ...tags].join(",") })];
  };
  home.library.landed = [imported(NOW, "/data/churn-movies/p/a", 30)];
  home.world.librarySize = 30;
  // The first attempt had failed already when this request joined.
  for (const mark of [[], [DIRECT_IMPORTED_TAG], [], ["churn-import-failed"]]) {
    list(...mark);
    expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
  }
  // The retry may leave out what the library has.
  const retry = (...files: [string, number][]): ImportEvidence => ({ service: "radarr", downloadId: HASH, title: 7, before: [[7, 4]],
    files: files.map(([name, size]) => [7, "/data/churn-movies/p/" + name, new Date(home.time.now).toISOString(), size]) });
  holds.importing("churn-request-late", retry(["b", 50]));
  list(DIRECT_IMPORTED_TAG);
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
  holds.importing("churn-request-late", retry(["a", 30], ["b", 50]));
  list(DIRECT_IMPORTED_TAG);
  expect(await home.used()).toBe(80);
  // Another copy starts from nothing.
  home.world.queue = [{ ...home.world.queue[0]!, added_on: home.time.now / 1000 + 1 }];
  home.library.landed = [];
  home.world.librarySize = 0;
  expect(await home.used()).toBe(80);
});

it.concurrent("a retry that lists what a joined request was credited with has it already", context => {
  const holds = downloadHolds(importState(context));
  const since = NOW - 60_000;
  holds.reserve(user.id, "late", 80, 0, () => {});
  holds.credit("late", `${HASH} ${since}`, new Map([["/a", 30], ["/c", 5]]), NOW);
  holds.importing("late", { service: "sonarr", downloadId: HASH, files: [[1, "/a", new Date(NOW).toISOString(), 30], [2, "/b", new Date(NOW).toISOString(), 45], [3, "/c", new Date(NOW).toISOString(), 5]] });
  expect(holds.imports()[0]![1].files.filter(file => !file[4]).map(([id]) => id)).toEqual([2]);
  const look = (added: number) => holds.observe(() => ({ state: "waiting", torrent: HASH, added }), NOW).get(user.id);
  expect(look(since)).toBe(45);
  expect(look(since + 1000)).toBe(80);
});

it.concurrent("another copy does not wait for what only an earlier attempt brought", context => {
  const holds = downloadHolds(importState(context));
  const since = NOW - 60_000;
  holds.reserve(user.id, "late", 100, 0, () => {});
  holds.credit("late", `${HASH} ${since}`, new Map([["/a", 30]]), NOW);
  // The retry leaves out what the library had. Of the 100 bytes, 5 are extras.
  holds.importing("late", { service: "sonarr", downloadId: HASH, files: [[2, "/b", new Date(NOW).toISOString(), 65]] });
  const added = NOW + 1000;
  const look = (asked: number) => holds.observe(() => ({ state: "waiting", torrent: HASH, added, size: 100 }), asked).get(user.id);
  expect(look(added)).toBe(100);
  const [ticket, evidence] = holds.imports()[0]!;
  // History names what it brought by its id.
  holds.landed([[ticket, evidence, evidence.files.filter(([id]) => id === 2)]]);
  expect(holds.imports()).toEqual([]);
  expect(look(added + 1)).toBeUndefined();
});

it.concurrent("reading the usage creates no file for the holds", async context => {
  const home = household(context);
  await home.quota.setEnabled(true);
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok" });
  expect(hasHolds(home.dir)).toBe(false);
});

it.concurrent("asks to try again when a resumed torrent's file may have landed", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row()];
  await home.poll(home.importer());
  home.land();
  home.library.landed = [];
  home.world.queue = [home.row(active)];
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  await expect(home.quota.reserve(user, 1, "more")).rejects.toMatchObject({ code: "disk_share_busy" });
});

it.concurrent("a joined request waits for the history of an import that was sent", async context => {
  const home = household(context);
  await home.quota.setEnabled(true);
  await claimMediaAttribution(home.attribution, { kind: "movie", tmdbId: 70 }, { id: user.id, name: user.name });
  downloadHolds(home.dir).reserve(user.id, "churn-request-late", 80, 0, () => {});
  // The first tag is of another title.
  home.world.queue = [home.row({ added_on: NOW / 1000 - 60, tags: ["churn-movie-10", "churn-movie-7", mediaOwnerTag(user.id), "churn-request-late", DIRECT_IMPORTED_TAG].join(",") })];
  home.land();
  home.library.landed = [];
  expect(await home.quota.summary(user)).toMatchObject({ state: "unavailable" });
  home.library.landed = [imported(NOW, "/data/churn-movies/Dune.mkv", 80)];
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 80 });
});

for (const landed of [false, true]) it.concurrent("a retry after the torrent was moved needs its space once, landed: " + landed, context => {
  const holds = downloadHolds(importState(context));
  holds.reserve(user.id, "ticket", 80, 0, () => {});
  const at = (folder: string): ImportEvidence => ({ service: "sonarr", downloadId: HASH,
    files: [[1, folder + "/1.mkv", new Date(NOW).toISOString(), 30], [2, folder + "/2.mkv", new Date(NOW).toISOString(), 50]] });
  const left = () => holds.observe(() => "waiting", NOW).get(user.id);
  holds.importing("ticket", at("/data"));
  if (landed) holds.landed([["ticket", at("/data"), at("/data").files.slice(0, 1)]]);
  holds.importing("ticket", at("/media2"));
  expect(left()).toBe(landed ? 50 : 80);
  const evidence = holds.imports()[0]![1];
  holds.landed([["ticket", evidence, evidence.files]]);
  expect(left()).toBeUndefined();
});

it.concurrent("two files of one name are not taken for a moved one", context => {
  const holds = downloadHolds(importState(context));
  holds.reserve(user.id, "ticket", 20, 0, () => {});
  const at = (...paths: string[]): ImportEvidence => ({ service: "radarr", downloadId: HASH, files: paths.map(one => [7, one, new Date(NOW).toISOString(), 10]) });
  holds.importing("ticket", at("/cd2/film.avi", "/other"));
  holds.landed([["ticket", at("/cd2/film.avi", "/other"), at("/cd2/film.avi").files]]);
  holds.importing("ticket", at("/cd1/film.avi", "/cd2/film.avi"));
  expect(holds.imports()[0]![1].files.filter(file => file[4]).map(file => file[1])).toEqual(["/cd2/film.avi"]);
});

it.concurrent("a landed file of unknown size can also count twice once its torrent is active", context => {
  const holds = downloadHolds(importState(context));
  holds.reserve(user.id, "ticket", 80, 0, () => {});
  const evidence: ImportEvidence = { service: "radarr", downloadId: HASH, files: [[7, "/a", new Date(NOW).toISOString()]] };
  holds.importing("ticket", evidence);
  holds.landed([["ticket", evidence, evidence.files]]);
  const doubled = new Set<string>();
  expect(holds.observe(() => ({ state: "counted", torrent: HASH, size: 80 }), NOW, NOW, undefined, doubled)).toEqual(new Map());
  expect(doubled).toEqual(new Set([user.id]));
});

it.concurrent("an odd added time of one download leaves everyone else's usage readable", async context => {
  const home = household(context, { users: ["sam"] });
  await home.quota.setEnabled(true);
  downloadHolds(home.dir).reserve("sam", "churn-request-s", 10, 0, () => {});
  home.world.queue = [home.row({ added_on: 1e300, tags: `churn-movie-7,${mediaOwnerTag("sam")},churn-request-s,${DIRECT_IMPORTED_TAG}` })];
  expect(await home.quota.summary(user)).toMatchObject({ state: "ok", usedBytes: 0 });
});

it.concurrent("a torrent that stops just short of the end still waits for its import", async context => {
  const home = household(context);
  await home.grab(undefined, true);
  home.world.queue = [home.row({ progress: 0.9995, state: "stalledDL" })];
  home.idleFor(IDLE_RELEASE_MS + IDLE_STEP_MS);
  expect(await home.used()).toBe(80);
});

for (const own of [true, false]) it.concurrent("a finished download is remembered while it is listed, with its own import: " + own, context => {
  const dir = importState(context);
  const holds = downloadHolds(dir);
  holds.reserve(user.id, "churn-request-a", 80, 0, () => {});
  if (own) holds.importing("churn-request-a", { service: "radarr", downloadId: HASH, files: [[7, "/a", new Date(NOW).toISOString(), 80]] });
  const row = { hash: HASH, size: 80, progress: 1, state: "stalledUP", added_on: NOW / 1000 - 60, tags: `churn-direct,${mediaOwnerTag(user.id)},churn-request-a` };
  const before = holds.revision(user.id);
  returnSpace(dir, row, NOW);
  expect(holds.reserve(user.id, "stale", 1, before, () => {})).toBe(false);
  const look = (fields: Partial<QbittorrentTorrent> = {}) => {
    const doubled = new Set<string>();
    return [observeDownloads(dir, [{ ...row, ...fields }], isActiveTorrent, NOW, NOW, undefined, doubled).get(user.id) ?? 0, doubled.size];
  };
  expect(look()).toEqual([0, 0]);
  expect(look(active)).toEqual([0, 1]);
  // Another copy brings all of it again.
  expect(look({ added_on: NOW / 1000 + 60 })).toEqual([80, 0]);
  returnSpace(dir, row);
  expect(look()).toEqual([0, 0]);
  expect(look(active)).toEqual([0, 0]);
});
