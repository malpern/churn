/**
 * The media worker: a separate process (and container) that repackages
 * library files so Apple devices can play them directly. It shares the
 * dashboard's image and configuration, but only it mounts the media folders
 * writable and runs ffmpeg, so the web-facing dashboard never does.
 *
 * Environment:
 * - MEDIA_WORKER_ROOTS: comma-separated folders to scan
 *   (default `/data/media/movies,/data/media/tv`).
 * - MEDIA_WORKER_INTERVAL_MS: time between passes with nothing to do (default 5 minutes).
 * - MEDIA_WORKER_DRY_RUN=1: probe and record, never write or rename.
 */
import { loadConfig } from "./config.js";
import { canStripDolbyVision, ffmpegRemuxDeps, probeFile } from "./media/ffmpeg.js";
import { writePendingMedia } from "./media/pending.js";
import { remuxFile } from "./media/remux.js";
import {
  announceReplacement,
  createMediaStateStore,
  listVideoFiles,
  removeLeftoverParts,
  waitForLibraryScan,
} from "./media/runtime.js";
import { restAfterPass, runMediaPass } from "./media/worker.js";
import { createJellyfinClient } from "./upstream/jellyfin.js";
import { createQbittorrentClient } from "./upstream/qbittorrent.js";
import { createArrClient } from "./upstream/servarr.js";

const DEFAULT_ROOTS = ["/data/media/movies", "/data/media/tv"];
const DEFAULT_INTERVAL_MS = 5 * 60_000;

const config = loadConfig();
const roots = (process.env.MEDIA_WORKER_ROOTS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const scanRoots = roots.length > 0 ? roots : DEFAULT_ROOTS;
const intervalMs = Number(process.env.MEDIA_WORKER_INTERVAL_MS) || DEFAULT_INTERVAL_MS;
const dryRun = process.env.MEDIA_WORKER_DRY_RUN === "1";
const timeoutMs = config.requestTimeoutMs;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
const jellyfin = createJellyfinClient(config.services.jellyfin, timeoutMs);
const sonarr = createArrClient("sonarr", config.services.sonarr, timeoutMs);
const radarr = createArrClient("radarr", config.services.radarr, timeoutMs);
const qbittorrent = createQbittorrentClient(config.qbittorrent, timeoutMs);
const store = createMediaStateStore(config.stateDir);
const ffmpeg = ffmpegRemuxDeps();

/** Repackaged since the last rest. */
const convertedInARow = new Set<string>();
let stopping = false;
let timer: NodeJS.Timeout | undefined;

/** Runs one pass and says how long to rest. */
async function pass(dovi: boolean): Promise<number> {
  const passStartedAt = Date.now();
  const previous = await store.read();
  const result = await runMediaPass(
    previous,
    {
      listLibraryFiles: () => listVideoFiles(scanRoots),
      // If qBittorrent can't be asked, treat everything as seeding: waiting a
      // pass is safe, breaking a seed is not.
      seedingPaths: async () => {
        const torrents = await qbittorrent.getTorrents();
        return torrents.map((torrent) => torrent.content_path ?? "").filter(Boolean);
      },
      // Nor is replacing a file someone may be watching.
      playingPaths: () => jellyfin.listPlayingPaths(),
      probe: (file) => probeFile(file),
      remux: dryRun
        ? async () => ({ ok: false, problems: ["dry run"] })
        : (file, plan) => remuxFile(file, plan, ffmpeg),
      // Only for the apps' benefit: failing to write it mustn't stop the work.
      reportPending: dryRun
        ? undefined
        : (files, left) =>
            writePendingMedia(config.stateDir, { passStartedAt, writtenAt: Date.now(), files, left }).catch(
              (error: unknown) => log(`media: could not say what is waiting: ${String(error)}`),
            ),
      announce: async (before, after) => {
        const owner = await announceReplacement(after, {
          listSeries: () => sonarr.listSeries(),
          listMovies: () => radarr.listMovies(),
          runSonarrCommand: (payload) => sonarr.runCommand(payload),
          runRadarrCommand: (payload) => radarr.runCommand(payload),
          refreshJellyfin: () => jellyfin.refreshLibrary(),
        });
        log(`media: ${before} -> ${after} (${owner} rescanned, Jellyfin refreshing)`);
        await waitForLibraryScan(() => jellyfin.isScanningLibrary(), sleep);
      },
      now: () => Date.now(),
      log,
    },
    { canStripDolbyVision: dovi },
  );
  // A dry run records nothing, so a real run later starts from scratch.
  if (!dryRun) {
    await store.write(result.state);
  }
  const { seeding, playing, recent } = result.waiting;
  if (result.converted.length > 0 || seeding + playing + recent > 0) {
    log(
      `media: pass done: ${result.converted.length} repackaged; waiting: ${seeding} seeding, ${playing} playing, ${recent} new`,
    );
  }
  const rest = restAfterPass(result, convertedInARow, Date.now(), intervalMs);
  if (rest > 0) {
    convertedInARow.clear();
  } else {
    result.converted.forEach((file) => convertedInARow.add(file));
  }
  return rest;
}

async function main(): Promise<void> {
  const dovi = await canStripDolbyVision();
  log(
    `media worker: roots ${scanRoots.join(", ")}; every ${Math.round(intervalMs / 1000)}s; Dolby Vision 7 ${dovi ? "converted" : "left for a swap"}${dryRun ? "; DRY RUN" : ""}`,
  );
  if (!dryRun) {
    for (const file of await removeLeftoverParts(scanRoots)) {
      log(`media: removed leftover ${file}`);
    }
  }
  const loop = async () => {
    let rest = intervalMs;
    try {
      rest = await pass(dovi);
    } catch (error) {
      log(`media: pass failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!stopping) {
      timer = setTimeout(loop, rest);
    }
  };
  await loop();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    log(`${signal} received, stopping`);
    process.exit(0);
  });
}

await main();
