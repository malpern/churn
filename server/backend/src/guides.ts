import path from "node:path";

import type { FindFilm } from "./film-ideas.js";
import { guideTopic, type GuideTopic } from "./guide-topics.js";
import { createKeptAnswers, type AskProblem, type ClaudeDesk } from "./kept-answers.js";
import type { StoryFile } from "./schemas/stories.js";
import { quotedFrom, readable, simple } from "./title-notes.js";
import {
  checkGuide,
  GUIDE_CHECK_WORST_MICROS,
  GUIDE_RESEARCH_WORST_MICROS,
  GUIDE_WORST_MICROS,
  researchGuide,
  writeGuide,
  type DraftGuide,
  type GuideParagraph,
  type GuideResearch,
  type WebPassage,
} from "./upstream/claude.js";
import { articleText, wikipediaPage } from "./wikipedia-reviews.js";
import { createWrittenOnce } from "./written-once.js";

const SHORTEST_ARTICLE = 1200;
const LONGEST_ARTICLE = 36_000;
/** With less than this left after checking, it isn't a guide. */
const FEWEST_PARAGRAPHS = 3;
const FEWEST_FILMS = 3;
/** Fewer pages than this besides Wikipedia, and there is no telling one writer's view from another's. */
const FEWEST_SITES = 2;
const RESEARCH_FOR_MS = 24 * 60 * 60 * 1000;
const MOST_RESEARCH = 20;

/** Parts of an article that say nothing about how films are made or what to watch. */
const LEAVE_OUT =
  /^(personal life|private life|early life|life|childhood|family|marriages?|relationships?|health|illness|death|politic|religio|controvers|allegation|legal|lawsuit|sexual|philanthrop|business|wealth|honou?rs|accolade|awards|filmography|works|discography|box office|statistics|festivals|film schools|references|notes|citations|sources|bibliography|further reading|external links|see also|footnotes|in popular culture)/i;

export type GuideState = "ok" | "ready" | "writing" | "unsourced" | AskProblem;

export interface GuideNow {
  state: GuideState;
  /** All of it, or while it is written what there is so far, without its films. */
  story?: StoryFile;
}

export interface GuideService {
  now(id: string): GuideNow;
  start(topic: GuideTopic, find: FindFilm): void;
  /** The finished ones, newest first. */
  list(): Array<{ topic: GuideTopic; story: StoryFile }>;
}

/**
 * Guides to a director, a kind of film, a movement or a technique, each
 * written once when someone asks, from its Wikipedia article and what Claude
 * finds on the web. A finished one is a story like those in `server/stories`.
 */
export function createGuides(options: {
  stateDir: string;
  desk: ClaudeDesk;
  timeoutMs: number;
  onWarning?: (message: string) => void;
}): GuideService {
  const { desk, timeoutMs } = options;
  const answers = createKeptAnswers<DraftGuide, StoryFile, "unavailable" | AskProblem, string>({
    ...options,
    filePath: path.join(options.stateDir, "guides.json"),
    worstMicros: GUIDE_WORST_MICROS,
  });
  const written = createWrittenOnce<string, GuideNow>({
    kept: (id) => {
      const story = answers.kept(id);
      return story && { state: "ok", story };
    },
    begun: { state: "writing" },
    failed: { state: "unavailable" },
  });

  const researched = new Map<string, { value: GuideResearch; until: number }>();

  async function write(topic: GuideTopic, find: FindFilm): Promise<GuideNow> {
    const whole = await articleText(topic.article, timeoutMs).catch(() => null);
    if (whole === null) return { state: "unavailable" };
    const text = readable(whole, LEAVE_OUT, LONGEST_ARTICLE);
    if (text.length < SHORTEST_ARTICLE) return { state: "unsourced" };
    const found = await research(topic);
    if (found.state !== "ok") return { state: found.state };
    const sources: Sources = { article: text, ...found.value };
    const answer = await answers.ask(topic.id, {
      call: async (apiKey) => {
        const { draft, micros } = await writeGuide(apiKey, { name: topic.name, article: text, research: found.value }, (part) => {
          const story = guideStory(topic, sourced(part, sources), sources, new Map());
          written.show(topic.id, { state: "writing", ...(story ? { story } : {}) });
        });
        return { value: draft, micros };
      },
      finish: async (raw) => {
        const draft = sourced(raw, sources);
        if (paragraphs(draft).length < FEWEST_PARAGRAPHS) return { state: "unavailable", useless: true };
        const checked = await check(draft, sources);
        if (checked.state !== "ok") return { state: checked.state };
        const films = await findFilms(checked.value, find);
        // Films that couldn't be looked up belong in it, so look again next time rather than keep it without them.
        if (films.missed) return { state: "unavailable" };
        if (films.found.size < FEWEST_FILMS || paragraphs(checked.value).length < FEWEST_PARAGRAPHS) {
          return { state: "unavailable", useless: true };
        }
        const story = guideStory(topic, checked.value, sources, films.found);
        return story ? { state: "ok", value: story, keep: true } : { state: "unavailable" };
      },
    });
    return answer.state === "ok" ? { state: "ok", story: answer.value } : { state: answer.state };
  }

  /** What the web says, kept a day so that trying again doesn't pay for the same searches. */
  async function research(topic: GuideTopic) {
    const earlier = researched.get(topic.id);
    if (earlier && earlier.until > Date.now()) return { state: "ok" as const, value: earlier.value };
    const answer = await desk.ask(GUIDE_RESEARCH_WORST_MICROS, async (apiKey) => {
      const { research: value, micros } = await researchGuide(apiKey, topic.name);
      return { value, micros };
    });
    if (answer.state !== "ok") return answer;
    const sites = new Set(answer.value.passages.map(({ url }) => siteOf(url)));
    // As final as a short article: searching again would cost as much and find the same.
    if (sites.size < FEWEST_SITES) return { state: "unsourced" as const };
    researched.set(topic.id, { value: answer.value, until: Date.now() + RESEARCH_FOR_MS });
    if (researched.size > MOST_RESEARCH) researched.delete(researched.keys().next().value!);
    return answer;
  }

  /** Has Claude compare each piece with its sources once more, and takes out what doesn't hold up. */
  async function check(draft: DraftGuide, sources: Sources) {
    const pieces = [...(draft.line ? [draft.line] : []), ...paragraphs(draft)];
    const answer = await desk.ask(GUIDE_CHECK_WORST_MICROS, async (apiKey) => {
      const { wrong, micros } = await checkGuide(apiKey, pieces.map((piece, index) => ({
        number: index + 1, text: piece.text, passages: passages(piece, sources),
      })));
      return { value: wrong, micros };
    });
    if (answer.state !== "ok") return answer;
    if (!answer.value) return { state: "unavailable" as const };
    const wrong = new Set(answer.value.map((number) => pieces[number - 1]));
    return { state: "ok" as const, value: keeping(draft, (piece) => !wrong.has(piece)) };
  }

  return {
    now: (id) => written.now(id),
    start: (topic, find) => written.start(topic.id, () => write(topic, find)),
    list: () => answers.all().reverse().flatMap(([id, story]) => {
      const topic = guideTopic(id);
      return topic ? [{ topic, story }] : [];
    }),
  };
}

const paragraphs = (draft: DraftGuide) => draft.sections.flatMap((section) => section.paragraphs);

function keeping(draft: DraftGuide, holds: (piece: GuideParagraph) => boolean): DraftGuide {
  return {
    line: draft.line && holds(draft.line) ? draft.line : null,
    sections: draft.sections
      .map((section) => ({ ...section, paragraphs: section.paragraphs.filter(holds) }))
      .filter((section) => section.paragraphs.length > 0),
  };
}

interface Sources extends GuideResearch {
  article: string;
}

/** Only what rests on words that are in a source, and films a source names. */
export function sourced(draft: DraftGuide, sources: Sources): DraftGuide {
  const quoted = [sources.article, ...sources.passages.map(({ text }) => text)].map(quotedFrom);
  const words = ` ${[sources.article, sources.notes, ...sources.passages.map(({ text }) => text)].map(simple).join(" ")} `;
  const { line, sections } = keeping(draft, (piece) => piece.evidence.every((evidence) => quoted.some((holds) => holds(evidence))));
  return {
    line,
    sections: sections.map((section) => ({
      ...section,
      films: section.films.filter((film) => words.includes(` ${simple(film.title)} `)),
    })),
  };
}

const webBehind = (piece: GuideParagraph, sources: Sources): WebPassage[] =>
  sources.passages.filter(({ text }) => piece.evidence.some(quotedFrom(text)));

/** The article's paragraphs around the words a piece rests on, and the web's own words. */
function passages(piece: GuideParagraph, sources: Sources): string[] {
  const found = [
    ...sources.article.split("\n").filter((passage) => piece.evidence.some(quotedFrom(passage))),
    ...webBehind(piece, sources).map(({ text }) => text),
  ];
  return found.length ? found : piece.evidence;
}

const siteOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");

/** Links to the pages the guide rests on, as the search's terms ask, each once. */
function readMore(draft: DraftGuide, sources: Sources): StoryFile["blocks"] {
  const pages = new Map<string, string>();
  for (const piece of [...(draft.line ? [draft.line] : []), ...paragraphs(draft)]) {
    for (const { url, title } of webBehind(piece, sources)) {
      const address = new URL(url).href.replace(/\(/g, "%28").replace(/\)/g, "%29");
      if (!pages.has(address)) pages.set(address, `[${plain(title).slice(0, 120)}](${address}), ${siteOf(url)}`);
    }
  }
  return pages.size ? [{ type: "heading", text: "Read more" }, { type: "text", text: [...pages.values()].join("\n\n") }] : [];
}

/** Each film once, where it is first recommended. */
async function findFilms(draft: DraftGuide, find: FindFilm) {
  let missed = false;
  const films = draft.sections.flatMap((section) => section.films);
  const ids = await Promise.all(films.map((film) => find(film).catch(() => {
    missed = true;
    return null;
  })));
  const found = new Map<object, number>();
  const used = new Set<number>();
  for (const [index, id] of ids.entries()) {
    if (id === null || used.has(id)) continue;
    used.add(id);
    found.set(films[index]!, id);
  }
  return { found, missed };
}

function guideStory(topic: GuideTopic, draft: DraftGuide, sources: Sources, found: Map<object, number>): StoryFile | null {
  if (draft.sections.length === 0) return null;
  const hero = found.values().next().value;
  return {
    title: topic.name,
    kicker: "Guide",
    ...(draft.line ? { subtitle: plain(draft.line.text) } : {}),
    byline: "Written by Claude. It can be wrong.",
    source: { name: "From Wikipedia and the web", url: wikipediaPage(topic.article) },
    ...(hero === undefined ? {} : { hero: { movie: hero } }),
    blocks: [...draft.sections.flatMap((section): StoryFile["blocks"] => {
      const movies = section.films.flatMap((film) => found.get(film) ?? []);
      return [
        { type: "heading", text: plain(section.heading) },
        { type: "text", text: section.paragraphs.map((paragraph) => unlinked(paragraph.text)).join("\n\n") },
        ...(movies.length ? [{ type: "titles" as const, movies }] : []),
      ];
    }), ...readMore(draft, sources)],
  };
}

/** Stories may link to anywhere; what Claude writes may not. */
const unlinked = (text: string) => text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[[\]<>`]/g, "").replace(/\s+/g, " ");
const plain = (text: string) => unlinked(text).replace(/\*/g, "");
