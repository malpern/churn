import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import type { AuthUser, ProfileRecord } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { grabTorrentDirect, importRecords, mediaOwnerTag } from "../src/direct-grab.js";
import { createDiskShareService } from "../src/disk-shares.js";
import { ABSENT_RELEASE_MS, downloadHolds } from "../src/download-holds.js";
import { UpstreamError } from "../src/errors.js";
import { fetchWithTimeout } from "../src/http.js";
import { createMediaAttributionStore } from "../src/media-attribution.js";
import type { QbittorrentAddTorrentInput, QbittorrentTorrent } from "../src/upstream/qbittorrent.js";

const HASH = "a".repeat(40);
const user: AuthUser = { id: "alex", name: "alex", isAdmin: false };

/** A 100-byte share over fake services, read through the production usage snapshot. */
function household(context: { onTestFinished: (done: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-held-"));
  context.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const service = { url: "http://arr.test", apiKey: "key" };
  const config = {
    requestTimeoutMs: 500, stateDir: dir,
    services: { sonarr: service, radarr: service },
    qbittorrent: { url: "http://q.test", apiKey: "key" },
  } as unknown as AppConfig;
  const attribution = createMediaAttributionStore({ stateDir: dir });
  const world = { queue: [] as QbittorrentTorrent[], librarySize: 0, tags: [] as string[] };
  const quota = createDiskShareService({
    config, attribution, onWarning: () => {},
    profiles: () => [{ id: "p", name: "alex", jellyfinUserId: user.id } as ProfileRecord],
    sources: {
      disk: async () => ({ diskSpace: [{ path: "/data", totalSpace: 100, freeSpace: 100 }], rootFolders: [{ path: "/data/media", accessible: true }] }),
      series: async () => [],
      movies: async () => [{ id: 7, tmdbId: 70, title: "Dune", statistics: { sizeOnDisk: world.librarySize } }],
      torrents: async () => world.queue,
    },
  });
  const grab = async (add: (input: QbittorrentAddTorrentInput) => void = () => {}) => {
    await quota.setEnabled(true);
    let elapsed = 0;
    const checks: (() => Promise<void>)[] = [];
    await grabTorrentDirect(config, { size: 80, downloadUrl: "https://q.test/file" },
      { kind: "movie", arrId: 7, title: "Dune", libraryPath: "/data/media/movies/Dune" },
      { actor: user, quota, monotonic: () => elapsed, pause: async ms => { elapsed += ms; },
        deferCleanup: work => { checks.push(work); }, client: {
        removeTags: async () => {}, deleteRequestTag: async () => {}, getTorrents: async () => world.queue, getDefaultSavePath: async () => "/data",
        ensureCategory: async () => {}, addTags: async () => {},
        addTorrent: async input => {
          world.tags = input.tags ?? [];
          add(input);
          return { added: 1, pending: 0, failed: 0, torrentIds: [] };
        },
      } }).catch(error => { if (error.code !== "download_unconfirmed") throw error; });
    for (const check of checks) await check();
  };
  const row = (fields: Partial<QbittorrentTorrent> = {}): QbittorrentTorrent => ({
    hash: HASH, name: "Dune", size: 80, progress: 1, state: "stalledUP", save_path: "/data/churn-movies",
    content_path: "/data/churn-movies/Dune.mkv", tags: world.tags.join(","), ...fields,
  });
  /** Bytes still held for this person, after one production snapshot. */
  const held = async () => {
    await quota.summary(user);
    let bytes = 0;
    const holds = downloadHolds(dir);
    holds.reserve(user.id, undefined, 1, holds.revision(user.id), value => { bytes = value; });
    return bytes;
  };
  return { config, dir, grab, held, quota, row, world, attribution };
}

const lostAnswer = () => { throw new UpstreamError("qbittorrent", "unreachable", "no answer"); };

it.concurrent("an active torrent with the right owner, ticket, hash and size replaces its hold", async context => {
  const home = household(context);
  await home.grab();
  const active = { progress: 0.5, state: "downloading" };
  const ticket = home.world.tags.find(tag => tag.startsWith("churn-request-"))!;
  for (const mismatch of [
    { tags: mediaOwnerTag(user.id) }, { tags: ticket }, { tags: `${ticket},${mediaOwnerTag("other")}` },
    { hash: "" }, { hash: "0".repeat(40) }, { size: 0 }, { size: undefined }, { progress: 1, state: "stalledUP" },
  ]) {
    home.world.queue = [home.row({ ...active, ...mismatch })];
    expect(await home.held(), JSON.stringify(mismatch)).toBe(80);
  }
  home.world.queue = [home.row(active)];
  expect(await home.held()).toBe(0);
  expect((await home.quota.summary(user)).downloadBytes).toBe(80);
});

it.concurrent("a download that finished before the first snapshot holds its space until the import lands", async context => {
  const home = household(context);
  await home.grab();
  home.world.queue = [home.row()];
  expect(await home.held()).toBe(80);

  const { records, journal } = importRecords(home.dir);
  mkdirSync(records);
  const ticket = home.world.tags.find(tag => tag.startsWith("churn-request-"));
  // Sent is not landed.
  writeFileSync(journal(home.row()), JSON.stringify({ ticket }));
  expect(await home.held()).toBe(80);
  writeFileSync(journal(home.row()), JSON.stringify({ ticket, completed: true }));
  home.world.librarySize = 80;
  expect(await home.held()).toBe(0);
  // Deleting the title then frees the share.
  home.world.librarySize = 0;
  await expect(home.quota.reserve(user, 90, "next")).resolves.toBe(true);
});

for (const [name, error] of [
  ["refused connection", new UpstreamError("qbittorrent", "unreachable", "down", undefined, true)],
  ["explicit rejection", new UpstreamError("qbittorrent", "http", "rejected")],
  ["bad key", new UpstreamError("qbittorrent", "unauthorized", "key", 403)],
] as const) it.concurrent("returns the space at once after a " + name, async context => {
  const home = household(context);
  await expect(home.grab(() => { throw error; })).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  expect(await home.held()).toBe(0);
});

it.concurrent("a lost answer keeps its hold until the torrent shows up late", async context => {
  const home = household(context);
  await home.grab(lostAnswer);
  expect(await home.held()).toBe(80);
  await expect(home.quota.reserve(user, 30, "second")).rejects.toMatchObject({ code: "disk_share_exceeded" });
  home.world.queue = [home.row({ progress: 0.1, state: "downloading" })];
  expect(await home.held()).toBe(0);
  await expect(home.quota.reserve(user, 30, "third")).rejects.toMatchObject({ code: "disk_share_exceeded" });
});

it.concurrent("a lost answer that never becomes a torrent is returned after a day of listings", async context => {
  const home = household(context);
  await home.grab(lostAnswer);
  expect(await home.held()).toBe(80);
  downloadHolds(home.dir).observe(() => "absent", Date.now() + ABSENT_RELEASE_MS);
  expect(await home.held()).toBe(0);
});

it("knows a refused connection from one that dropped after delivery", async context => {
  const server = createServer(socket => { socket.once("data", () => socket.destroy()); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const post = () => fetchWithTimeout("qbittorrent", `http://127.0.0.1:${port}/`, { method: "POST", body: "x" }, 5_000);
  context.onTestFinished(() => { server.close(); });
  await expect(post()).rejects.toMatchObject({ kind: "unreachable", undelivered: false });
  await new Promise(resolve => server.close(resolve));
  await expect(post()).rejects.toMatchObject({ kind: "unreachable", undelivered: true });
});
