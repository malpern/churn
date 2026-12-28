import { execFile } from "node:child_process";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";

/** YouTube's ids. Everything handed to a program or used in a file name is checked against this. */
export const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** About a gigabyte at 25 MB each. */
const MOST_KEPT = 40;
const AT_ONCE = 2;
/** Fetched before anyone asked, for a page that is open: beside the ones asked for, never ahead of them. */
const EARLY_AT_ONCE = 2;
const EARLY_AN_HOUR = 30;
const HOUR_MS = 60 * 60_000;
const FETCH_TIMEOUT_MS = 90_000;
/** A trailer that couldn't be had isn't asked for again at once: YouTube is quick to block. */
const FAILED_FOR_MS = 10 * 60_000;

export type TrailerFileState = "none" | "fetching" | "ready" | "failed";

/** Puts the trailer `id` in the MP4 `file`. */
export type FetchTrailer = (id: string, file: string) => Promise<void>;

/**
 * Trailers as files, so every app plays them in its own player. Each is
 * fetched when someone asks for it, and the ones watched lately are kept.
 */
export interface TrailerFiles {
  state(id: string): Promise<TrailerFileState>;
  /** Starts fetching unless that is done, under way or has just failed. `state` says how it goes. */
  start(id: string): Promise<TrailerFileState>;
  /**
   * The same for one that may never be watched. It stays `none` when enough
   * have been fetched this way lately, or YouTube has just refused one.
   */
  startEarly(id: string): Promise<TrailerFileState>;
  /** How it stands once it's no longer being fetched, or after `ms`. */
  settled(id: string, ms: number): Promise<TrailerFileState>;
  /** Where a ready one is. */
  file(id: string): Promise<{ path: string; size: number } | null>;
}

export function createTrailerFiles(options: {
  dir: string;
  fetch?: FetchTrailer;
  now?: () => number;
  onWarning?: (message: string) => void;
}): TrailerFiles {
  const { dir } = options;
  const fetchTrailer = options.fetch ?? fetchWithYtDlp;
  const now = options.now ?? Date.now;
  const fetching = new Map<string, Promise<void>>();
  const failed = new Map<string, number>();
  const waiting: Array<() => void> = [];
  let running = 0;
  let earlyRunning = 0;
  let earlyStarts: number[] = [];
  let noneEarlyUntil = 0;

  const place = (id: string) => path.join(dir, `${id}.mp4`);

  async function file(id: string) {
    if (!YOUTUBE_ID.test(id)) return null;
    const found = await stat(place(id)).catch(() => null);
    return found?.isFile() && found.size > 0 ? { path: place(id), size: found.size } : null;
  }

  async function state(id: string): Promise<TrailerFileState> {
    if (fetching.has(id)) return "fetching";
    if (await file(id)) return "ready";
    return (failed.get(id) ?? 0) > now() ? "failed" : "none";
  }

  async function run(id: string): Promise<void> {
    if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    await get(id);
    const next = waiting.shift();
    if (next) next();
    else running -= 1;
  }

  async function runEarly(id: string): Promise<void> {
    earlyRunning += 1;
    await get(id);
    earlyRunning -= 1;
  }

  function mayStartEarly(): boolean {
    earlyStarts = earlyStarts.filter((at) => at > now() - HOUR_MS);
    return earlyRunning < EARLY_AT_ONCE && earlyStarts.length < EARLY_AN_HOUR && noneEarlyUntil <= now();
  }

  /** Never throws: `failed` remembers. */
  async function get(id: string): Promise<void> {
    const work = path.join(dir, `${id}.part`);
    try {
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      const part = path.join(work, "trailer.mp4");
      await fetchTrailer(id, part);
      // It comes with the date the video was uploaded, which would make it the first to go.
      const fetched = new Date(now());
      await utimes(part, fetched, fetched);
      await rename(part, place(id));
      failed.delete(id);
      await prune();
    } catch (error) {
      failed.set(id, now() + FAILED_FOR_MS);
      noneEarlyUntil = now() + FAILED_FOR_MS;
      options.onWarning?.(`Could not fetch the trailer ${id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
      fetching.delete(id);
    }
  }

  /** Keeps the ones watched last. */
  async function prune(): Promise<void> {
    const names = (await readdir(dir)).filter((name) => name.endsWith(".mp4"));
    const files = await Promise.all(names.map(async (name) => ({ name, used: (await stat(path.join(dir, name))).mtimeMs })));
    files.sort((a, b) => b.used - a.used);
    await Promise.all(files.slice(MOST_KEPT).map(({ name }) => rm(path.join(dir, name), { force: true })));
  }

  return {
    state,
    async start(id) {
      if (!YOUTUBE_ID.test(id)) return "failed";
      const before = await state(id);
      if (before === "ready") {
        const time = new Date(now());
        await utimes(place(id), time, time).catch(() => {});
      }
      // Two may have asked while the disk was looked at.
      if (before !== "none" || fetching.has(id)) return before === "none" ? "fetching" : before;
      fetching.set(id, run(id));
      return "fetching";
    },
    async startEarly(id) {
      if (!YOUTUBE_ID.test(id)) return "failed";
      const before = await state(id);
      if (before !== "none") return before;
      if (fetching.has(id)) return "fetching";
      if (!mayStartEarly()) return "none";
      earlyStarts.push(now());
      fetching.set(id, runEarly(id));
      return "fetching";
    },
    async settled(id, ms) {
      const job = fetching.get(id);
      if (job) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([job, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
        clearTimeout(timer);
      }
      return state(id);
    },
    file,
  };
}

/** H.264 and AAC, which every device plays, with the index first so it can start before all of it has arrived. */
export function ytDlpArguments(id: string, file: string): string[] {
  return [
    "--no-config", "--no-playlist", "--no-progress", "--quiet", "--no-warnings", "--no-cache-dir",
    "--js-runtimes", "node", "--socket-timeout", "15", "--max-filesize", "300M", "--match-filters", "duration<900",
    "--format", "bv*[vcodec^=avc1][height<=1080]+ba[ext=m4a]/b[ext=mp4]", "--merge-output-format", "mp4",
    "--postprocessor-args", "ffmpeg:-movflags +faststart",
    "--output", file, "--", `https://www.youtube.com/watch?v=${id}`,
  ];
}

const fetchWithYtDlp: FetchTrailer = (id, file) =>
  new Promise((resolve, reject) => {
    execFile("yt-dlp", ytDlpArguments(id, file), { timeout: FETCH_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, _, stderr) => {
      if (error) reject(new Error(String(stderr).trim().split("\n").at(-1) || error.message));
      else resolve();
    });
  });

/** The id in a YouTube address, such as Jellyfin keeps. */
export function youtubeId(address: string | undefined): string | undefined {
  try {
    const url = new URL(address ?? "");
    const host = url.hostname.replace(/^www\.|^m\./, "");
    const id = host === "youtu.be" ? url.pathname.slice(1)
      : host === "youtube.com" ? url.searchParams.get("v") ?? url.pathname.replace(/^\/embed\//, "") : "";
    return YOUTUBE_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}
