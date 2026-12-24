import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { parse, type DefaultTreeAdapterTypes as HTML } from "parse5";

import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { FictionEvent, FictionSnapshot, type FictionCalendarResponse } from "./schemas/fiction.js";

const SITE = "https://thisdayinfiction.com";
const EVENT_PATH = /^\/event\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/$/i;
const MAX_PAGE_BYTES = 256 * 1024;
const MINUTE_MS = 60_000;

// A source event's year may describe the episode instead of the series.
const editorial: Record<string, Pick<FictionEvent, "tvdbId" | "note">> = {
  "13c96734-c6bd-4131-bd35-662cdc2f3bb7": {
    tvdbId: 84912, note: "Galentine’s Day · Season 2, Episode 16",
  },
  "e60a1781-8985-49de-b2a1-79d74d29ec46": { note: "Marty arrives in 2015." },
  "61c3294b-8e5e-4fa0-b948-a65bcd07e648": { note: "A Christmas Eve party at Nakatomi Plaza." },
};

function elements(node: HTML.Node, tag: string): HTML.Element[] {
  const matches: HTML.Element[] = [];
  if ("tagName" in node && node.tagName === tag) matches.push(node);
  if ("childNodes" in node) {
    for (const child of node.childNodes) matches.push(...elements(child, tag));
  }
  return matches;
}

function text(node: HTML.Node): string {
  if ("value" in node) return node.value;
  return "childNodes" in node ? node.childNodes.map(text).join("") : "";
}

function label(node: HTML.Node): string {
  return text(node).replace(/\s+/g, " ").trim();
}

export function parseFictionDate(html: string, date: string): FictionEvent[] {
  const calendarDate = new Date(`${date}T12:00:00Z`);
  const heading = `${calendarDate.toLocaleDateString("en-US", {
    timeZone: "UTC", month: "long", day: "numeric",
  })} in Fiction`;
  const month = calendarDate.getUTCMonth() + 1;
  const day = calendarDate.getUTCDate();
  const main = elements(parse(html), "main")[0];
  const title = main && elements(main, "h1")[0];
  if (!title || label(title) !== heading) throw new Error("Unexpected fiction calendar date page");

  const result = new Map<string, FictionEvent>();
  for (const card of elements(main, "article")) {
    const badge = elements(card, "span")[0];
    if (!badge) throw new Error("Missing fiction calendar media type");
    const kind = { Movie: "movie", "TV Show": "series" }[label(badge) as "Movie" | "TV Show"];
    if (kind !== "movie" && kind !== "series") continue;
    const link = elements(card, "a").find((anchor) =>
      label(anchor) && EVENT_PATH.test(anchor.attrs.find(({ name }) => name === "href")?.value ?? ""));
    const href = link?.attrs.find(({ name }) => name === "href")?.value;
    const id = href && EVENT_PATH.exec(href)?.[1];
    if (!link || !href || !id) throw new Error("Missing fiction calendar event link");
    const rawTitle = label(link);
    const year = /^(.*) \((\d{4})\)$/.exec(rawTitle);
    result.set(id, {
      id, month, day, kind, title: year?.[1] ?? rawTitle,
      sourceYear: year ? Number(year[2]) : null, sourceURL: SITE + href,
      ...editorial[id],
    });
  }
  return [...result.values()];
}

const cacheSchema = Type.Object({
  attemptedDate: Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
  snapshot: Type.Optional(Type.Object({ ...FictionSnapshot.properties, events: Type.Array(FictionEvent) })),
});
type Cache = Static<typeof cacheSchema>;

export interface FictionCalendarOptions {
  stateDir: string;
  timeZone: string;
  now?: () => Date;
  fetchPage?: typeof fetch;
  onWarning: (message: string) => void;
}

export function createFictionCalendar(options: FictionCalendarOptions) {
  const now = options.now ?? (() => new Date());
  const fetchPage = options.fetchPage ?? fetch;
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: options.timeZone, calendar: "gregory", numberingSystem: "latn",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const dayAt = (instant: Date) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
  const file = path.join(options.stateDir, "fiction-calendar.json");
  let cache: Cache | undefined;
  let pending: Promise<void> | undefined;
  let ticker: ReturnType<typeof setInterval> | undefined;

  async function restore() {
    let contents: string;
    try {
      contents = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
    let stored: unknown;
    try {
      stored = JSON.parse(contents);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (Check(cacheSchema, stored)) return stored;

    // Recover on the next date without repeating a same-day attempt whose
    // cache was damaged. The owner can still see the initial warning in logs.
    options.onWarning("Fiction calendar cache is invalid; recovering from its modification date");
    return { attemptedDate: dayAt((await stat(file)).mtime) };
  }

  async function save(next: Cache) {
    await mkdir(options.stateDir, { recursive: true });
    const temp = file + ".tmp";
    await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
    await rename(temp, file);
    cache = next;
  }

  async function fetchToday() {
    cache ??= await restore();
    const date = dayAt(now());
    if (cache?.attemptedDate === date) return;

    // Save the attempt before connecting so failures and service restarts
    // do not trigger another request on the same household date.
    await save({ ...cache, attemptedDate: date });
    const [, month, day] = date.split("-").map(Number);
    const response = await fetchPage(`${SITE}/date/${month}/${day}/`, {
      redirect: "error",
      headers: { accept: "text/html", "user-agent": "Churn Home Calendar (daily HTML prototype)" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/html") || !response.body) {
      await response.body?.cancel();
      throw new Error(`Fiction calendar returned HTTP ${response.status}`);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let html = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_PAGE_BYTES) throw new Error("Fiction calendar page is too large");
        html += decoder.decode(value, { stream: true });
      }
      html += decoder.decode();
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const events = parseFictionDate(html, date);
    await save({ attemptedDate: date, snapshot: { date, fetchedAt: now().toISOString(), events } });
  }

  function refresh() {
    pending ??= fetchToday().catch((error: unknown) => {
      options.onWarning(`Fiction calendar refresh failed: ${String(error)}`);
    }).finally(() => { pending = undefined; });
    return pending;
  }

  function read(): FictionCalendarResponse {
    const date = dayAt(now());
    const snapshot = cache?.snapshot;
    if (!snapshot) {
      return { status: !pending && cache?.attemptedDate === date ? "unavailable" : "pending", date };
    }
    return { status: snapshot.date === date ? "ready" : "stale", date, snapshot };
  }

  return {
    read,
    refresh,
    start() {
      void refresh();
      ticker ??= setInterval(() => { void refresh(); }, MINUTE_MS).unref();
    },
    async stop() {
      clearInterval(ticker);
      ticker = undefined;
      await pending;
    },
  };
}
