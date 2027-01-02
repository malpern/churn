import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type { LibraryFile, MediaState } from "./worker.js";

const VIDEO_EXTENSIONS = new Set([".mkv", ".mp4", ".m4v", ".mov", ".avi", ".ts", ".m2ts", ".webm", ".wmv"]);
/** Folders a NAS or the OS keeps beside media, never media itself. */
const SKIP_DIRS = new Set(["#recycle", "@eadir", "#snapshot", "lost+found"]);
export const PART_SUFFIX = ".churn-part";

/** Every video file under the roots, skipping hidden files and NAS folders. */
export async function listVideoFiles(roots: string[]): Promise<LibraryFile[]> {
  const files: LibraryFile[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name.toLowerCase())) {
          await walk(full);
        }
      } else if (entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        try {
          const info = await stat(full);
          files.push({ path: full, size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          // Gone since the listing; the next pass sees the truth.
        }
      }
    }
  };
  for (const root of roots) {
    await walk(root);
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Remove half-written files left by a repackage that was interrupted (the
 * container stopped mid-run). Only hidden `*.churn-part` files are touched.
 */
export async function removeLeftoverParts(roots: string[]): Promise<string[]> {
  const removed: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name.toLowerCase())) {
          await walk(full);
        }
      } else if (entry.name.startsWith(".") && entry.name.endsWith(PART_SUFFIX)) {
        await unlink(full).catch(() => undefined);
        removed.push(full);
      }
    }
  };
  for (const root of roots) {
    await walk(root);
  }
  return removed;
}

export function createMediaStateStore(stateDir: string) {
  const file = path.join(stateDir, "media-compat.json");
  return {
    file,
    async read(): Promise<MediaState> {
      try {
        const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<MediaState>;
        return { files: parsed.files && typeof parsed.files === "object" ? parsed.files : {} };
      } catch {
        return { files: {} };
      }
    },
    async write(state: MediaState): Promise<void> {
      await mkdir(stateDir, { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, file);
    },
  };
}

export interface LibraryOwners {
  listSeries(): Promise<Array<{ id?: number; path?: string }>>;
  listMovies(): Promise<Array<{ id?: number; path?: string }>>;
  runSonarrCommand(payload: Record<string, unknown>): Promise<unknown>;
  runRadarrCommand(payload: Record<string, unknown>): Promise<unknown>;
  refreshJellyfin(): Promise<void>;
}

/**
 * After a file changed name, rescan the series or movie that owns it so the
 * arr tracks the new file, then have Jellyfin pick it up.
 */
export async function announceReplacement(file: string, owners: LibraryOwners): Promise<string> {
  const within = (folder: string | undefined) =>
    folder !== undefined && file.startsWith(`${folder.replace(/\/+$/, "")}/`);
  let owner = "no arr";
  const series = (await owners.listSeries().catch(() => [])).find((item) => within(item.path));
  if (series?.id !== undefined) {
    await owners.runSonarrCommand({ name: "RescanSeries", seriesId: series.id });
    owner = `Sonarr series ${series.id}`;
  } else {
    const movie = (await owners.listMovies().catch(() => [])).find((item) => within(item.path));
    if (movie?.id !== undefined) {
      await owners.runRadarrCommand({ name: "RescanMovie", movieId: movie.id });
      owner = `Radarr movie ${movie.id}`;
    }
  }
  await owners.refreshJellyfin();
  return owner;
}

const SCAN_CHECK_MS = 2_000;
const SCAN_LIMIT_MS = 5 * 60_000;

/**
 * Waits for Jellyfin to finish reading the library. Asking it to refresh again
 * stops a scan that is running, so going straight on to the next file could
 * leave the last one pointing at a file that is gone. Gives up after a while,
 * or when Jellyfin can't say.
 */
export async function waitForLibraryScan(
  isScanning: () => Promise<boolean>,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  for (let waited = 0; waited < SCAN_LIMIT_MS; waited += SCAN_CHECK_MS) {
    // First, as a scan just asked for may not have begun.
    await sleep(SCAN_CHECK_MS);
    try {
      if (!(await isScanning())) {
        return;
      }
    } catch {
      // Jellyfin can't say. The next pass asks it what is playing, and stops if it is down.
      return;
    }
  }
}
