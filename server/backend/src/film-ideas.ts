import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { MICROS, type ConnectionStore } from "./connections.js";
import { ClaudeError, suggestFilms, WORST_CASE_MICROS, type FilmIdea } from "./upstream/claude.js";

const MOST_FILMS = 500;
/** How long an answer that led to no films is kept, so pressing again doesn't pay for another. */
const UNMATCHED_FOR_MS = 24 * 60 * 60 * 1000;
const VERSION = 1;

/** A suggestion matched to a real film. */
export interface FoundIdea {
  tmdbId: number;
  reason: string;
}

export type IdeasState = "ok" | "off" | "limit" | "refused" | "unavailable";

/**
 * Suggestions Claude makes for a film when someone asks. Each answer is kept,
 * so a film costs something only the first time, whoever asks.
 */
export interface FilmIdeas {
  /** What was already answered for a film, without asking Claude. */
  kept(tmdbId: number): FoundIdea[] | undefined;
  ask(
    film: { tmdbId: number; title: string; year?: number },
    find: (idea: FilmIdea) => Promise<number | null>,
  ): Promise<{ state: IdeasState; ideas: FoundIdea[] }>;
  refused(): boolean;
  forgetRefusal(): void;
}

export function createFilmIdeas(options: {
  /** Kept with the settings rather than the cache, because each answer cost something. */
  stateDir: string;
  connections: ConnectionStore;
  onWarning?: (message: string) => void;
}): FilmIdeas {
  const { connections, onWarning = () => {} } = options;
  const filePath = path.join(options.stateDir, "film-ideas.json");
  const answers = load(filePath);
  const asking = new Map<number, Promise<{ state: IdeasState; ideas: FoundIdea[] }>>();
  /** Set aside for requests under way, so several at once can't pass the limit together. */
  let reserved = 0;
  /** Spent but not recorded, because the file couldn't be written. It still counts toward the limit. */
  let unrecorded = 0;
  /** Paid answers none of whose films were found, by film: Radarr may just have been unreachable. */
  const unmatched = new Map<number, { ideas: FilmIdea[]; until: number }>();
  let refused = false;
  let last: Promise<unknown> = Promise.resolve();

  function save(): Promise<void> {
    const next = last.then(async () => {
      await mkdir(options.stateDir, { recursive: true });
      const temporary = `${filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: VERSION, films: [...answers] }), "utf8");
      await rename(temporary, filePath);
    }).catch(() => onWarning("Could not keep Claude's suggestions; asking again will cost again."));
    last = next;
    return next;
  }

  async function count(micros: number): Promise<void> {
    try {
      await connections.addSpend(micros);
    } catch {
      unrecorded += micros;
      onWarning("Could not record what Claude's suggestions cost; it still counts toward the limit until Churn restarts.");
    }
  }

  async function run(film: { tmdbId: number; title: string; year?: number }, find: (idea: FilmIdea) => Promise<number | null>) {
    const claude = connections.claude();
    if (!claude?.enabled) return { state: "off" as const, ideas: [] };
    const earlier = unmatched.get(film.tmdbId);
    if (earlier && earlier.until > Date.now()) return match(film.tmdbId, earlier.ideas, find);
    const limit = (claude.monthlyLimitCents / 100) * MICROS;
    if (connections.spent() + unrecorded + reserved + WORST_CASE_MICROS > limit) return { state: "limit" as const, ideas: [] };
    reserved += WORST_CASE_MICROS;
    let answer: { ideas: FilmIdea[]; micros: number };
    try {
      answer = await suggestFilms(claude.apiKey, film);
      refused = false;
      await count(answer.micros);
    } catch (error) {
      const known = error instanceof ClaudeError ? error : new ClaudeError("unavailable", true);
      // When the answer never arrived it may still be billed, so count the most it could be.
      if (known.mayCost) await count(WORST_CASE_MICROS);
      refused = known.kind === "invalid_key" || known.kind === "no_credit";
      onWarning(known.message);
      return { state: refused ? "refused" as const : "unavailable" as const, ideas: [] };
    } finally {
      reserved -= WORST_CASE_MICROS;
    }
    unmatched.set(film.tmdbId, { ideas: answer.ideas, until: Date.now() + UNMATCHED_FOR_MS });
    if (unmatched.size > MOST_FILMS) unmatched.delete(unmatched.keys().next().value!);
    return match(film.tmdbId, answer.ideas, find);
  }

  async function match(film: number, suggested: FilmIdea[], find: (idea: FilmIdea) => Promise<number | null>) {
    // A film that can't be found is left out, which also catches any Claude made up.
    let missed = false;
    const found = await Promise.all(suggested.map(async (idea) => {
      const tmdbId = await find(idea).catch(() => {
        missed = true;
        return null;
      });
      return tmdbId === null || tmdbId === film ? [] : [{ tmdbId, reason: idea.reason }];
    }));
    const ideas = [...new Map(found.flat().map((idea) => [idea.tmdbId, idea])).values()];
    if (!ideas.length) return { state: "unavailable" as const, ideas };
    // Some films couldn't be looked up: show the rest now, and look for them all again next time.
    if (missed) return { state: "ok" as const, ideas };
    unmatched.delete(film);
    answers.set(film, ideas);
    if (answers.size > MOST_FILMS) answers.delete(answers.keys().next().value!);
    await save();
    return { state: "ok" as const, ideas };
  }

  return {
    kept: (tmdbId) => answers.get(tmdbId),
    ask(film, find) {
      const known = answers.get(film.tmdbId);
      if (known) return Promise.resolve({ state: "ok", ideas: known });
      let current = asking.get(film.tmdbId);
      if (!current) {
        current = run(film, find).finally(() => asking.delete(film.tmdbId));
        asking.set(film.tmdbId, current);
      }
      return current;
    },
    refused: () => refused,
    forgetRefusal() { refused = false; },
  };
}

function load(filePath: string): Map<number, FoundIdea[]> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { version?: number; films?: Array<[number, FoundIdea[]]> };
    return new Map(parsed.version === VERSION ? parsed.films : []);
  } catch {
    // Only a cache: a missing or damaged one starts again.
    return new Map();
  }
}
