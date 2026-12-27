import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { MICROS, type ConnectionStore } from "./connections.js";
import { ClaudeError } from "./upstream/claude.js";

const MOST_KEPT = 500;
/** How long an answer that couldn't be kept is remembered, so pressing again doesn't pay for another. */
const UNKEPT_FOR_MS = 24 * 60 * 60 * 1000;
const VERSION = 1;

export type AskProblem = "off" | "limit" | "refused" | "unavailable";

/** The one way churn asks Claude for anything, so every feature shares the household's limit. */
export interface ClaudeDesk {
  ask<T>(worstMicros: number, call: (apiKey: string) => Promise<{ value: T; micros: number }>):
    Promise<{ state: "ok"; value: T } | { state: AskProblem }>;
  refused(): boolean;
  forgetRefusal(): void;
}

export function createClaudeDesk(options: {
  connections: ConnectionStore;
  onWarning?: (message: string) => void;
}): ClaudeDesk {
  const { connections, onWarning = () => {} } = options;
  /** Set aside for requests under way, so several at once can't pass the limit together. */
  let reserved = 0;
  /** Spent but not recorded, because the file couldn't be written. It still counts toward the limit. */
  let unrecorded = 0;
  let refused = false;

  async function count(micros: number): Promise<void> {
    try {
      await connections.addSpend(micros);
    } catch {
      unrecorded += micros;
      onWarning("Could not record what Claude cost; it still counts toward the limit until Churn restarts.");
    }
  }

  return {
    async ask(worstMicros, call) {
      const claude = connections.claude();
      if (!claude?.enabled) return { state: "off" };
      const limit = (claude.monthlyLimitCents / 100) * MICROS;
      if (connections.spent() + unrecorded + reserved + worstMicros > limit) return { state: "limit" };
      reserved += worstMicros;
      try {
        const { value, micros } = await call(claude.apiKey);
        refused = false;
        await count(micros);
        return { state: "ok", value };
      } catch (error) {
        const known = error instanceof ClaudeError ? error : new ClaudeError("unavailable", true);
        // When the answer never arrived it may still be billed, so count the most it could be.
        if (known.mayCost) await count(worstMicros);
        refused = known.kind === "invalid_key" || known.kind === "no_credit";
        onWarning(known.message);
        return { state: refused ? "refused" : "unavailable" };
      } finally {
        reserved -= worstMicros;
      }
    },
    refused: () => refused,
    forgetRefusal() { refused = false; },
  };
}

/** What became of an answer: worth keeping, or only good enough to show until next time. */
export type Finished<Kept, State extends string> =
  | { state: "ok"; value: Kept; keep: boolean }
  /** `useless` when finishing the same answer again would end no better. */
  | { state: State; useless?: boolean };

/**
 * Answers Claude gives about something, usually a film by its TMDB id, when
 * someone asks. Each is kept, so it costs something only the first time,
 * whoever asks.
 */
export interface KeptAnswers<Raw, Kept, State extends string, Key extends number | string = number> {
  /** What was already answered, without asking Claude. */
  kept(key: Key): Kept | undefined;
  /** Everything answered, oldest first. */
  all(): Array<[Key, Kept]>;
  ask(key: Key, work: {
    call: (apiKey: string) => Promise<{ value: Raw; micros: number }>;
    finish: (raw: Raw) => Promise<Finished<Kept, State>>;
  }): Promise<{ state: "ok"; value: Kept } | { state: State | AskProblem }>;
}

export function createKeptAnswers<Raw, Kept, State extends string, Key extends number | string = number>(options: {
  /** With the settings rather than the cache, because each answer cost something. */
  filePath: string;
  desk: ClaudeDesk;
  worstMicros: number;
  onWarning?: (message: string) => void;
}): KeptAnswers<Raw, Kept, State, Key> {
  type Answer = { state: "ok"; value: Kept } | { state: State | AskProblem };
  const { filePath, desk, worstMicros, onWarning = () => {} } = options;
  const answers = load<Key, Kept>(filePath);
  const asking = new Map<Key, Promise<Answer>>();
  /** Paid answers that couldn't be finished: whatever looks films up may just have been unreachable. */
  const unkept = new Map<Key, { raw: Raw; until: number }>();
  let last: Promise<unknown> = Promise.resolve();

  function save(): Promise<void> {
    const next = last.then(async () => {
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: VERSION, films: [...answers] }), "utf8");
      await rename(temporary, filePath);
    }).catch(() => onWarning("Could not keep Claude's answer; asking again will cost again."));
    last = next;
    return next;
  }

  async function run(key: Key, work: Parameters<KeptAnswers<Raw, Kept, State, Key>["ask"]>[1]): Promise<Answer> {
    const earlier = unkept.get(key);
    let raw: Raw;
    if (earlier && earlier.until > Date.now()) raw = earlier.raw;
    else {
      const answer = await desk.ask(worstMicros, work.call);
      if (answer.state !== "ok") return answer;
      raw = answer.value;
      unkept.set(key, { raw, until: Date.now() + UNKEPT_FOR_MS });
      if (unkept.size > MOST_KEPT) unkept.delete(unkept.keys().next().value!);
    }
    const finished = await work.finish(raw);
    if (finished.state !== "ok") {
      if ("useless" in finished && finished.useless) unkept.delete(key);
      return { state: finished.state as State };
    }
    const { value, keep } = finished as { value: Kept; keep: boolean };
    if (keep) {
      unkept.delete(key);
      answers.set(key, value);
      if (answers.size > MOST_KEPT) answers.delete(answers.keys().next().value!);
      await save();
    }
    return { state: "ok", value };
  }

  return {
    kept: (key) => answers.get(key),
    all: () => [...answers],
    ask(key, work) {
      const known = answers.get(key);
      if (known !== undefined) return Promise.resolve({ state: "ok", value: known });
      let current = asking.get(key);
      if (!current) {
        current = run(key, work).finally(() => asking.delete(key));
        asking.set(key, current);
      }
      return current;
    },
  };
}

function load<Key, Kept>(filePath: string): Map<Key, Kept> {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { version?: number; films?: Array<[Key, Kept]> };
    return new Map(parsed.version === VERSION ? parsed.films : []);
  } catch {
    // Only a cache: a missing or damaged one starts again.
    return new Map();
  }
}
