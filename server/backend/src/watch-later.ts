import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const FILENAME = "watch-later.json";
const VERSION = 1;
/** Far more than anyone keeps; it only stops the file growing without end. */
export const MAX_SAVED = 1_000;

export type SavedKind = "movie" | "series";

/** A title one person means to watch. It need not be in the library. */
export interface SavedTitle {
  kind: SavedKind;
  /** TMDB's id for a movie, TVDB's for a series: the ids search results are keyed by. */
  id: number;
  tmdbId?: number;
  title: string;
  year?: number;
  overview?: string;
  /** A path on this server. */
  imageUrl?: string;
  savedAt: string;
}

export const savedKey = (title: Pick<SavedTitle, "kind" | "id">): string => `${title.kind}:${title.id}`;

/** What each person means to watch. It belongs to the person: nobody else sees it. */
export interface WatchLaterStore {
  /** Newest first. */
  list(userId: string): SavedTitle[];
  /** Saving a title again leaves it where it was. */
  save(userId: string, title: Omit<SavedTitle, "savedAt">): Promise<void>;
  remove(userId: string, kind: SavedKind, id: number): Promise<void>;
  /** Takes out titles since watched, unless one was saved again in the meantime. */
  watched(userId: string, titles: SavedTitle[]): Promise<void>;
}

export function createWatchLaterStore(options: {
  stateDir: string;
  now?: () => Date;
  onWarning?: (message: string) => void;
}): WatchLaterStore {
  const filePath = path.join(options.stateDir, FILENAME);
  const now = options.now ?? (() => new Date());
  let users = load(filePath, options.onWarning ?? (() => {}));
  // One change at a time, so two devices at once can't undo each other.
  let last: Promise<unknown> = Promise.resolve();

  function change(userId: string, edit: (current: SavedTitle[]) => SavedTitle[]): Promise<void> {
    const next = last.then(async () => {
      const current = users.get(userId) ?? [];
      const edited = edit(current);
      if (edited === current || (edited.length === 0 && current.length === 0)) return;
      const all = new Map(users).set(userId, edited.slice(0, MAX_SAVED));
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: VERSION, users: Object.fromEntries(all) }), {
          encoding: "utf8",
          mode: 0o600,
        });
        await rename(temporary, filePath);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      users = all;
    });
    last = next.catch(() => {});
    return next;
  }

  return {
    list: (userId) => [...(users.get(userId) ?? [])],
    save: (userId, title) =>
      change(userId, (current) =>
        current.some((entry) => savedKey(entry) === savedKey(title))
          ? current
          : [{ ...title, savedAt: now().toISOString() }, ...current]),
    remove: (userId, kind, id) =>
      change(userId, (current) => current.filter((entry) => savedKey(entry) !== savedKey({ kind, id }))),
    watched: (userId, titles) =>
      change(userId, (current) =>
        current.filter((entry) =>
          !titles.some((title) => savedKey(title) === savedKey(entry) && title.savedAt === entry.savedAt))),
  };
}

function load(filePath: string, onWarning: (message: string) => void): Map<string, SavedTitle[]> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      version?: number;
      users?: Record<string, unknown>;
    };
    if (parsed.version !== VERSION || !parsed.users || typeof parsed.users !== "object") return new Map();
    return new Map(
      Object.entries(parsed.users).map(([user, list]) => [user, Array.isArray(list) ? list.filter(isSaved) : []]),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      onWarning(`Could not read Watch Later: ${error instanceof Error ? error.message : String(error)}`);
    }
    return new Map();
  }
}

function isSaved(value: unknown): value is SavedTitle {
  const entry = value as SavedTitle | null;
  return (
    typeof entry === "object" &&
    entry !== null &&
    (entry.kind === "movie" || entry.kind === "series") &&
    Number.isSafeInteger(entry.id) &&
    entry.id > 0 &&
    typeof entry.title === "string" &&
    typeof entry.savedAt === "string"
  );
}
