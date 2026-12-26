import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const FILENAME = "your-ratings.json";
const VERSION = 1;
/** Far more than anyone rates; it only stops the file growing without end. */
export const MAX_RATINGS = 5_000;

export const VERDICTS = ["disliked", "liked", "loved"] as const;
export type Verdict = (typeof VERDICTS)[number];
export type RatedKind = "movie" | "show";

/** A title one person was asked about, and what they said if they answered. */
export interface YourRating {
  kind: RatedKind;
  tmdbId: number;
  /** Absent when they were asked and let it go, so nobody asks again. */
  verdict?: Verdict;
  title: string;
  year?: number;
  genres: string[];
  at: string;
}

export type RatedTitle = Pick<YourRating, "kind" | "tmdbId" | "title" | "year" | "genres">;

/**
 * What each person thought of what they watched. It belongs to the person, not
 * the household: nobody else sees it, and it steers only their recommendations.
 */
export interface YourRatingStore {
  /** Newest first. */
  list(userId: string): YourRating[];
  rate(userId: string, title: RatedTitle, verdict: Verdict): Promise<void>;
  /** Takes a rating back. The title still counts as asked about. */
  clear(userId: string, kind: RatedKind, tmdbId: number): Promise<void>;
  /** Remembers that someone was asked. Keeps a rating they have already given. */
  asked(userId: string, title: RatedTitle): Promise<void>;
}

export function createYourRatingStore(options: {
  stateDir: string;
  now?: () => Date;
  onWarning?: (message: string) => void;
}): YourRatingStore {
  const filePath = path.join(options.stateDir, FILENAME);
  const now = options.now ?? (() => new Date());
  let users = load(filePath, options.onWarning ?? (() => {}));
  // One change at a time, so two devices at once can't undo each other.
  let last: Promise<unknown> = Promise.resolve();

  function change(userId: string, edit: (current: YourRating[]) => YourRating[]): Promise<void> {
    const next = last.then(async () => {
      const current = users.get(userId) ?? [];
      const edited = edit(current);
      if (edited === current) return;
      const all = new Map(users).set(userId, edited.slice(0, MAX_RATINGS));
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

  const others = (list: YourRating[], kind: RatedKind, tmdbId: number) =>
    list.filter((entry) => entry.kind !== kind || entry.tmdbId !== tmdbId);
  const has = (list: YourRating[], kind: RatedKind, tmdbId: number) =>
    list.find((entry) => entry.kind === kind && entry.tmdbId === tmdbId);

  return {
    list: (userId) => [...(users.get(userId) ?? [])],
    rate: (userId, title, verdict) =>
      change(userId, (current) => [
        { ...title, verdict, at: now().toISOString() },
        ...others(current, title.kind, title.tmdbId),
      ]),
    clear: (userId, kind, tmdbId) =>
      change(userId, (current) => {
        const mine = has(current, kind, tmdbId);
        if (!mine?.verdict) return current;
        const { verdict: _, ...rest } = mine;
        return [rest, ...others(current, kind, tmdbId)];
      }),
    asked: (userId, title) =>
      change(userId, (current) =>
        has(current, title.kind, title.tmdbId) ? current : [{ ...title, at: now().toISOString() }, ...current]),
  };
}

function load(filePath: string, onWarning: (message: string) => void): Map<string, YourRating[]> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      version?: number;
      users?: Record<string, unknown>;
    };
    if (parsed.version !== VERSION || !parsed.users || typeof parsed.users !== "object") return new Map();
    return new Map(
      Object.entries(parsed.users).map(([user, list]) => [user, Array.isArray(list) ? list.filter(isRating) : []]),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      onWarning(`Could not read ratings: ${error instanceof Error ? error.message : String(error)}`);
    }
    return new Map();
  }
}

function isRating(value: unknown): value is YourRating {
  const entry = value as YourRating | null;
  return (
    typeof entry === "object" &&
    entry !== null &&
    (entry.kind === "movie" || entry.kind === "show") &&
    Number.isSafeInteger(entry.tmdbId) &&
    entry.tmdbId > 0 &&
    typeof entry.title === "string" &&
    Array.isArray(entry.genres) &&
    (entry.verdict === undefined || VERDICTS.includes(entry.verdict))
  );
}
