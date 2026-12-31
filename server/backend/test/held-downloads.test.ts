import { createRequire } from "node:module";
import path from "node:path";
import { expect, it } from "vitest";

import { importState } from "./import-state.js";
import type { AuthUser, ProfileRecord } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { grabTorrentDirect, mediaOwnerTag, observeDownloads, removeTorrents } from "../src/direct-grab.js";
import { createDirectImporter, DEFAULT_IMPORT_RETRY_MS, settleImports, type DirectImporter, type DirectImporterDeps } from "../src/direct-import.js";
import { createDiskShareService, type UsageSources } from "../src/disk-shares.js";
import { downloadHolds, IDLE_RELEASE_MS, IDLE_STEP_MS } from "../src/download-holds.js";
import { UpstreamError } from "../src/errors.js";
import { fetchWithTimeout } from "../src/http.js";
import { createLibraryScanWatcher } from "../src/library-scan.js";
import { claimMediaAttribution, createMediaAttributionStore } from "../src/media-attribution.js";
import { isActiveTorrent } from "../src/qbittorrent-activity.js";
import type { ServarrHistoryRecord } from "../src/upstream/servarr.js";
import type { QbittorrentAddTorrentInput, QbittorrentTorrent } from "../src/upstream/qbittorrent.js";

const HASH = "a".repeat(40);
const active = { progress: 0.5, state: "downloading" };
const user: AuthUser = { id: "alex", name: "alex", isAdmin: false };

/** A 100-byte share over fake services, read through the production usage snapshot. */
function household(context: { onTestFinished: (done: () => void) => void }, share: { enabled?: boolean; diskFails?: boolean } = {}) {
  const dir = importState(context);
  const service = { url: "http://arr.test", apiKey: "key" };
  const config = {
    requestTimeoutMs: 500, stateDir: dir,
    services: { sonarr: service, radarr: service },
    qbittorrent: { url: "http://q.test", apiKey: "key" },
  } as unknown as AppConfig;
  const attribution = createMediaAttributionStore({ stateDir: dir });
  const world = { queue: [] as QbittorrentTorrent[], librarySize: 0, offline: false, tags: [] as string[] };
  const scans: unknown[] = [];
  const library = { file: 4 as number | undefined, status: "started", landed: [] as ServarrHistoryRecord[] };
  // Typed in full, so a new upstream call cannot reach the network from here.
  const sources: UsageSources = {
    disk: async () => {
      if (share.diskFails) throw new Error("offline");
      return { diskSpace: [{ path: "/data", totalSpace: 100, freeSpace: 100 }], rootFolders: [{ path: "/data/media", accessible: true }] };
    },
    series: async () => [],
    movies: async () => [{ id: 7, tmdbId: 70, title: "Dune", statistics: { sizeOnDisk: world.librarySize } }],
    torrents: async () => {
      if (world.offline) throw new Error("offline");
      return world.queue;
    },
    history: async () => library.landed,
    scan: async (service, command) => { scans.push([service, command]); },
  };
  const quota = createDiskShareService({
    config, attribution, onWarning: () => {},
    profiles: () => [{ id: "p", name: "alex", jellyfinUserId: user.id } as ProfileRecord],
    sources,
  });
  const addTags = async (_: unknown, tags: string[]) => { world.tags.push(...tags); };
  const removeTags = async (_: unknown, tags: string[]) => { world.tags = world.tags.filter(tag => !tags.includes(tag)); };
  /** `listed` puts the torrent in the queue as soon as it is added. */
  const grab = async (add: (input: QbittorrentAddTorrentInput) => void = () => {}, listed = false) => {
    await quota.setEnabled(share.enabled ?? true);
    // The movie route records who asked for a title nobody owned.
    await claimMediaAttribution(attribution, { kind: "movie", tmdbId: 70 }, { id: user.id, name: user.name });
    return grabTorrentDirect(config, { size: 80, downloadUrl: "https://q.test/file" },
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
  const agrees = async () => {
    const { remainingBytes } = await quota.summary(user);
    const [admin] = (await quota.adminSummary()).users;
    expect(admin!.usedBytes).toBe(100 - remainingBytes!);
    await expect(quota.reserve(user, remainingBytes! + 1, "too-big")).rejects.toMatchObject({ code: "disk_share_exceeded" });
    if (!remainingBytes) return;
    await expect(quota.reserve(user, remainingBytes, "fits")).resolves.toBe(true);
    quota.release(user.id, remainingBytes, "fits");
  };
  const ticket = () => world.tags.find(tag => tag.startsWith("churn-request-"))!;
  /** An importer over a fake arr. A new one is what a restart leaves. */
  const importer = (log: string[] = [], now = Date.now, history = sources.history) => {
    const deps: DirectImporterDeps = {
      fileNames: async () => ["Dune.mkv"],
      preview: async () => [{ path: "/data/churn-movies/Dune.mkv", movie: { id: 7 } }],
      start: async () => ({ id: 1, status: "queued" }),
      command: async () => ({ id: 1, status: library.status }),
      fileIds: async () => new Map([[7, library.file]]),
      history, addTags, removeTags,
    };
    return createDirectImporter(config, { now, log: message => log.push(message), deps });
  };
  const land = () => {
    library.file = 9;
    library.status = "completed";
    library.landed = [{ eventType: "downloadFolderImported", movieId: 7, data: { droppedPath: "/data/churn-movies/Dune.mkv" }, date: new Date().toISOString() }];
    world.librarySize = 80;
  };
  const poll = async (importer: DirectImporter) => { await importer.poll([row()]); world.queue = [row()]; };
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
    for (const end = clock + ms; clock < end;) {
      clock += IDLE_STEP_MS;
      observeDownloads(dir, world.queue, isActiveTorrent, clock);
    }
  };
  let clock = Date.now();
  return { agrees, idleFor, config, deleteTitle, dir, grab, importer, land, library, lock, poll, quota, row, scans, ticket, used, world };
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

for (const [name, run] of [
  ["whose result was missed during a restart", async home => { await home.poll(home.importer()); }],
  ["that failed for good", async home => {
    let time = Date.now();
    const importer = home.importer([], () => time);
    home.library.status = "failed";
    while (!home.world.tags.includes("churn-import-failed")) {
      expect(await home.used()).toBe(80);
      await home.poll(importer);
      time += DEFAULT_IMPORT_RETRY_MS;
    }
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
  const importer = home.importer([], undefined, async () => { reads++; return []; });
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
  expect(observeDownloads(dir, rows, () => true)).toEqual(new Map([[user.id, 50]]));
  expect(reads).toBeLessThanOrEqual(3 * rows.length);
});

it("starts the day of an unanswered add without anyone checking their share", async context => {
  const home = household(context);
  await expect(home.grab(lostAnswer)).rejects.toThrow();
  let time = Date.now();
  let listing: () => QbittorrentTorrent[] = () => [];
  const service = { apiKey: "key", url: "http://arr.test" };
  const watcher = createLibraryScanWatcher({ ...home.config, services: { sonarr: service, radarr: service, jellyfin: service } } as AppConfig, {
    now: () => time, getTorrents: async () => listing(), getImports: async () => [], refresh: async () => {},
    resolve: async () => [], resolveDirect: async () => false, recategorize: async () => [], importer: { poll: async () => {} },
  });
  const pollFor = async (ms: number) => {
    for (const end = time + ms; time < end;) {
      await watcher.pollOnce();
      time += IDLE_STEP_MS;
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
    holds.importing(ticket, { service, downloadId, files: files.map(([id, path]) => [id, path]), since });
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
    return 40 - holds.observe(() => "waiting").get(user.id)!;
  };
  expect(await settled({ episodeId: 11 })).toBe(0);
  expect(requests).toEqual([["sonarr", since], ["radarr", since]]);
  // None of these is this download bringing in episode 12 after it was sent.
  expect(await settled({ episodeId: 12, date: "2026-01-02T03:04:04Z" })).toBe(0);
  expect(await settled({ episodeId: 12, eventType: "grabbed" })).toBe(0);
  expect(await settled({ episodeId: 12, downloadId: undefined })).toBe(0);
  expect(await settled({ episodeId: 12, downloadId: "c".repeat(40) })).toBe(0);
  expect(await settled({ episodeId: 12, data: { droppedPath: source(12, "other") } })).toBe(0);
  expect(await settled({ episodeId: 12 })).toBe(10);
  // The other release of episode 11 waits for its own import.
  // The arr did not start this download, so only the path names it.
  expect(await settled({ episodeId: 11, downloadId: undefined, data: { droppedPath: source(11, "other") } })).toBe(20);
});

for (const [name, error] of [
  ["refused connection", new UpstreamError("qbittorrent", "unreachable", "down", undefined, true)],
  ["explicit rejection", new UpstreamError("qbittorrent", "http", "rejected")],
  ["bad key", new UpstreamError("qbittorrent", "unauthorized", "key", 403)],
] as const) it.concurrent("returns the space at once after a " + name, async context => {
  const home = household(context);
  await expect(home.grab(() => { throw error; })).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  expect(await home.used()).toBe(0);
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
