import type { AuthUser } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { grabTorrentDirect, observeDownloads } from "../src/direct-grab.js";
import { createDirectImporter, type DirectImporterDeps, type DirectImportFile } from "../src/direct-import.js";
import { downloadHolds } from "../src/download-holds.js";
import type { ServarrHistoryRecord } from "../src/upstream/servarr.js";
import type { QbittorrentTorrent } from "../src/upstream/qbittorrent.js";
import { importState } from "./import-state.js";

export const A = "a".repeat(40);
export const B = "b".repeat(40);
export const MINUTE = 60_000;
export const user: AuthUser = { id: "alex", name: "alex", isAdmin: false };

/** One series, from the request to the library, over a fake qBittorrent and Sonarr. */
export function household(context: { onTestFinished: (done: () => void) => void }) {
  const stateDir = importState(context);
  const service = { url: "http://arr.test", apiKey: "key" };
  const config = { stateDir, requestTimeoutMs: 500, services: { sonarr: service, radarr: service, jellyfin: service },
    qbittorrent: { url: "http://q.test", apiKey: "key" } } as unknown as AppConfig;
  const time = { now: Date.parse("2026-01-02T03:04:05Z") };
  const world = {
    queue: [] as QbittorrentTorrent[],
    library: new Map<number, number>(),
    history: [] as ServarrHistoryRecord[],
    commands: [] as { files: DirectImportFile[]; queued: string; status: string }[],
    starting: () => {},
    /** An import whose answer never came. */
    lost: { status: "completed" },
    series: 3,
    /** No history can be read. */
    offline: false,
    checking: () => {},
  };
  const retag = (hash: string, change: (tags: string[]) => string[]) => {
    for (const row of world.queue) if (row.hash === hash) row.tags = change(row.tags!.split(",").filter(Boolean)).join(",");
  };
  const addTags = async (hash: string, tags: string[]) => retag(hash, old => [...new Set([...old, ...tags])]);
  const removeTags = async (hash: string, tags: string[]) => retag(hash, old => old.filter(tag => !tags.includes(tag)));
  const getTorrents = async () => world.queue.map(row => ({ ...row }));
  const folder = (hash: string) => `/data/churn-tv/${hash[0]}`;
  const request = async (hash: string, during: Partial<QbittorrentTorrent> = {}, kind: "series" | "movie" = "series") => {
    let elapsed = 0;
    await grabTorrentDirect(config, { title: "Show", size: 80, downloadUrl: "http://x.test/t", infoHash: hash },
      { kind, arrId: world.series, title: "Show" }, {
        actor: user, monotonic: () => elapsed, pause: async (ms: number) => { elapsed += ms; },
        quota: {
          reserve: async (actor, bytes, ticket) => {
            const holds = downloadHolds(stateDir);
            return holds.reserve(actor.id, ticket, bytes, holds.revision(actor.id), () => {});
          },
          release: () => {},
        },
        client: {
          getTorrents, getDefaultSavePath: async () => "/data", ensureCategory: async () => {}, deleteRequestTag: async () => {},
          addTags: async (hashes: string[], tags: string[]) => { for (const one of hashes) await addTags(one, tags); },
          removeTags: async (hashes: string[], tags: string[]) => { for (const one of hashes) await removeTags(one, tags); },
          addTorrent: async input => {
            world.queue.push({ hash, infohash_v1: hash, name: "Show " + hash[0], size: 80, progress: 0.1, state: "downloading",
              save_path: input.savePath, category: input.category, tags: input.tags!.join(","), content_path: folder(hash), ...during });
            return { added: 1, pending: 0, failed: 0, torrentIds: [] };
          },
        } as NonNullable<Parameters<typeof grabTorrentDirect>[3]>["client"],
      });
    const row = world.queue.find(one => one.hash === hash)!;
    Object.assign(row, { progress: 1, state: "uploading", content_path: folder(hash) });
    return row;
  };
  /** Which episodes each release brings. */
  const episodes: Record<string, number[]> = { [A]: [1], [B]: [1] };
  const deps: Partial<DirectImporterDeps> = {
    root: async () => "/data", queue: getTorrents, commands: async () => [...world.commands, world.lost].map(({ status }) => ({ name: "ManualImport", status })), addTags, removeTags,
    history: async (_, since) => { if (world.offline) throw new Error("offline"); return world.history.filter(({ date }) => Date.parse(date!) >= Date.parse(since)); },
    fileNames: async hash => episodes[hash]!.map(id => `${hash[0]}/${id}.mkv`),
    preview: async (_, input) => {
      const hash = [A, B].find(one => folder(one) === input.folder)!;
      return episodes[hash]!.map(id => ({ path: `${folder(hash)}/${id}.mkv`, size: 40, series: { id: world.series }, episodes: [{ id }] }));
    },
    start: async (_, files) => {
      world.starting();
      return { id: world.commands.push({ files, queued: new Date(time.now).toISOString(), status: "started" }), status: "queued" };
    },
    command: async (_, id) => {
      world.checking();
      const { files, queued, status } = world.commands[id - 1]!;
      return { id, name: "ManualImport", queued, status, body: { files } };
    },
    fileIds: async target => new Map(target.arrId === world.series ? target.episodeIds.map(id => [id, world.library.get(id)]) : []),
  };
  /** Each poll uses a new importer, so nothing depends on what one remembers. */
  const poll = async (times = 1) => {
    for (let index = 0; index < times; index++) {
      time.now += MINUTE / 2;
      await createDirectImporter(config, { deps, now: () => time.now, retryMs: MINUTE, timeoutMs: 10 * MINUTE }).poll(await getTorrents());
    }
  };
  const land = (hash: string, ids: number[]) => {
    for (const id of ids) {
      world.library.set(id, 50 + id);
      world.history.push({ eventType: "downloadFolderImported", seriesId: world.series, episodeId: id, downloadId: hash,
        date: new Date(time.now).toISOString(), data: { droppedPath: `${folder(hash)}/${id}.mkv` } });
    }
  };
  const sent = () => world.commands.map(({ files }) => files[0]!.downloadId);
  const held = () => observeDownloads(stateDir, world.queue, () => false, time.now).get(user.id) ?? 0;
  return { config, deps, getTorrents, time, stateDir, episodes, held, land, poll, request, sent, world };
}
