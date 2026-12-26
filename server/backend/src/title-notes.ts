import path from "node:path";

import { findAll, type FindFilm, type FoundIdea } from "./film-ideas.js";
import { createKeptAnswers, type AskProblem, type ClaudeDesk } from "./kept-answers.js";
import { NOTES_WORST_MICROS, writeNotes, type DraftNotes } from "./upstream/claude.js";
import { articleText, titleLinks, wikipediaPage } from "./wikipedia-reviews.js";

/** Less than this and there is nothing to write notes from. */
const SHORTEST_ARTICLE = 1500;
const LONGEST_ARTICLE = 18_000;
const SHORTEST_EVIDENCE = 25;
const NOTICE = 3;
/** Long enough for every page that is waiting to hear, short enough that trying again is soon possible. */
const LATELY_MS = 60_000;
/** Articles grow, but not by the hour. */
const UNSOURCED_FOR_MS = 24 * 60 * 60 * 1000;
const MOST_LATELY = 200;

export interface TitleNotes {
  why: string;
  notice: Array<{ heading: string; text: string }>;
  cameFrom: FoundIdea[];
  ledTo: FoundIdea[];
  source: { name: string; url: string };
}

export type NotesState = "ok" | "ready" | "writing" | "unsourced" | AskProblem;

/** What there is to show about a film now: everything, what is written so far, or why there is nothing. */
export interface NotesNow extends Partial<TitleNotes> {
  state: NotesState;
}

/** A short introduction to a film, written once when someone asks, from its Wikipedia article alone. */
export interface TitleNotesService {
  /** Costs nothing. */
  now(tmdbId: number): NotesNow;
  /** Starts writing unless that is done or under way. `now` says how it goes. */
  start(tmdbId: number, find: FindFilm): void;
}

export function createTitleNotes(options: {
  stateDir: string;
  desk: ClaudeDesk;
  timeoutMs: number;
  onWarning?: (message: string) => void;
}): TitleNotesService {
  const answers = createKeptAnswers<DraftNotes, TitleNotes, "unavailable">({
    ...options,
    filePath: path.join(options.stateDir, "title-notes.json"),
    worstMicros: NOTES_WORST_MICROS,
  });
  const writing = new Map<number, Partial<TitleNotes>>();
  /** What came of asking when there is nothing to keep, for everyone looking at the film just then. */
  const lately = new Map<number, NotesNow & { until: number }>();

  /** `unsourced` when too little is written about the film to say anything. */
  async function read(tmdbId: number): Promise<{ title: string; text: string } | "unsourced"> {
    const { article } = await titleLinks("movie", tmdbId, options.timeoutMs);
    const text = article ? readable(await articleText(article, options.timeoutMs)) : "";
    return article && text.length >= SHORTEST_ARTICLE ? { title: article, text } : "unsourced";
  }

  async function write(tmdbId: number, find: FindFilm): Promise<NotesNow> {
    const article = await read(tmdbId).catch(() => null);
    if (!article) return { state: "unavailable" };
    if (article === "unsourced") return { state: "unsourced" };
    const source = { name: "Wikipedia", url: wikipediaPage(article.title) };
    const answer = await answers.ask(tmdbId, {
      call: async (apiKey) => {
        const { draft, micros } = await writeNotes(apiKey, article, (part) => {
          writing.set(tmdbId, { ...shown(supported(part, article.text)), source });
        });
        return { value: supported(draft, article.text), micros };
      },
      finish: async (draft) => {
        const { why, notice } = shown(draft);
        if (!why || notice.length < 2) return { state: "unavailable" };
        const [from, to] = await Promise.all((["from", "to"] as const).map((direction) =>
          findAll(tmdbId, draft.films.filter((film) => film.direction === direction), find)));
        return {
          state: "ok",
          // Films that couldn't be looked up are looked for again next time.
          keep: !from!.missed && !to!.missed,
          value: { why, notice, cameFrom: from!.found, ledTo: to!.found, source },
        };
      },
    });
    return answer.state === "ok" ? { state: "ok", ...answer.value } : { state: answer.state };
  }

  return {
    now(tmdbId) {
      const kept = answers.kept(tmdbId);
      if (kept) return { state: "ok", ...kept };
      const part = writing.get(tmdbId);
      if (part) return { state: "writing", ...part };
      const recent = lately.get(tmdbId);
      if (!recent || recent.until < Date.now()) return { state: "ready" };
      const { until: _, ...now } = recent;
      return now;
    },
    start(tmdbId, find) {
      if (answers.kept(tmdbId) || writing.has(tmdbId)) return;
      const recent = lately.get(tmdbId);
      if (recent?.state === "unsourced" && recent.until > Date.now()) return;
      writing.set(tmdbId, {});
      void write(tmdbId, find).catch((): NotesNow => ({ state: "unavailable" })).then((outcome) => {
        lately.set(tmdbId, { ...outcome, until: Date.now() + (outcome.state === "unsourced" ? UNSOURCED_FOR_MS : LATELY_MS) });
        if (lately.size > MOST_LATELY) lately.delete(lately.keys().next().value!);
        writing.delete(tmdbId);
      });
    },
  };
}

function shown({ why, notice }: DraftNotes): Pick<TitleNotes, "notice"> & Partial<Pick<TitleNotes, "why">> {
  return {
    ...(why ? { why: why.text } : {}),
    notice: notice.slice(0, NOTICE).map(({ heading, text }) => ({ heading, text })),
  };
}

/**
 * Only what the article backs up. Claude has to copy the words each statement
 * rests on; a statement whose words aren't there is dropped. A film counts as
 * an influence only when those words name it.
 */
export function supported(draft: DraftNotes, article: string): DraftNotes {
  const written = simple(article);
  const holds = (evidence: string) => {
    const words = simple(evidence);
    return words.length >= SHORTEST_EVIDENCE && written.includes(words);
  };
  return {
    why: draft.why && holds(draft.why.evidence) ? draft.why : null,
    notice: draft.notice.filter((note) => holds(note.evidence)),
    films: draft.films.filter((film) => holds(film.evidence) && ` ${simple(film.evidence)} `.includes(` ${simple(film.title)} `)),
  };
}

function simple(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Sections that tell the story, or say nothing about the film itself. */
const LEAVE_OUT =
  /plot|synopsis|^story$|^summary|ending|interpretation|explanation|^(voice )?cast|characters?$|box office|home (media|video)|accolade|award|references|^notes|see also|external links|further reading|bibliography|citations|^sources|track ?list|marketing|distribution|^release/i;
/** What says most about how a film works, and what it borrowed and led to, first. */
const FIRST = /influence|inspiration|legacy|theme|style|analysis|cinematograph|direct|writing|develop|music|design/i;

/** The parts of an article worth reading before the film: how it was made and what it means, never the plot. */
export function readable(article: string): string {
  const parts = article.split(/^(={2,6})\s*(.+?)\s*\1\s*$/m);
  const sections: Array<{ heading: string; text: string }> = [];
  let leaving = 0;
  let first = false;
  // [before, "==", "Heading", text, "===", "Heading", text, ...]
  for (let index = 1; index < parts.length; index += 3) {
    const level = parts[index]!.length;
    const heading = parts[index + 1]!;
    if (leaving && level > leaving) continue;
    leaving = LEAVE_OUT.test(heading) ? level : 0;
    if (level === 2) first = FIRST.test(heading);
    const text = parts[index + 2]!.trim();
    if (leaving || !text) continue;
    const section = { heading, text: `## ${heading}\n${text}` };
    if (first || FIRST.test(heading)) sections.splice(sections.findIndex((other) => !FIRST.test(other.heading)) >>> 0, 0, section);
    else sections.push(section);
  }
  let result = parts[0]!.trim();
  for (const { text } of sections) {
    const room = LONGEST_ARTICLE - result.length - 2;
    if (room < 400) break;
    // Cut at a sentence, so nothing half said is quoted as fact.
    result += `\n\n${text.length <= room ? text : text.slice(0, room).replace(/[^.!?]*$/, "")}`;
  }
  return result.slice(0, LONGEST_ARTICLE);
}
