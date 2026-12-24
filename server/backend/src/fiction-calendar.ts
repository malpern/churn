import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { parse, type DefaultTreeAdapterTypes as HTML } from "parse5";

import type { FictionCalendarResponse, FictionEvent, FictionSnapshot } from "./schemas/fiction.js";

const SITE = "https://thisdayinfiction.com";
const EVENT_PATH = /^\/event\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\/$/i;
const MAX_PAGE_BYTES = 256 * 1024;
const MINUTE_MS = 60_000;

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
    });
  }
  return [...result.values()];
}

interface Cache {
  attemptedDate: string;
  snapshot?: FictionSnapshot;
}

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
    try {
      return JSON.parse(await readFile(file, "utf8")) as Cache;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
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
    if (!snapshot) return { status: "pending", date };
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
