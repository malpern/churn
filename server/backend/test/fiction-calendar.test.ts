import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import { createFictionCalendar, parseFictionDate } from "../src/fiction-calendar.js";

const filmId = "61c3294b-8e5e-4fa0-b948-a65bcd07e648";
const seriesId = "13c96734-c6bd-4131-bd35-662cdc2f3bb7";

function card(id: string, kind: string, title: string) {
  return `<article><a href="/event/${id}/"><img src="unused.jpg"></a>
    <span>${kind}</span><a href="/event/${id}/">${title}</a>
    <p>Unneeded description that must not be sent to clients.</p></article>`;
}

function page(date: string, content: string) {
  return `<main><h1>${date} in Fiction</h1>${content}</main>`;
}

test("date parser extracts only linked movie and TV facts and deduplicates event links", () => {
  const film = card(filmId, "Movie", "Film &amp; Title <span>(1988)</span>");
  const series = card(seriesId, "TV Show", "Show Title");
  const book = card("01234567-abcd-ef01-2345-6789abcdef01", "Literature", "Book");
  expect(parseFictionDate(page("December 24", film + book + series + film), "2026-12-24")).toEqual([
    { id: filmId, title: "Film & Title", kind: "movie", sourceYear: 1988, month: 12, day: 24,
      sourceURL: `https://thisdayinfiction.com/event/${filmId}/`,
      note: "A Christmas Eve party at Nakatomi Plaza." },
    { id: seriesId, title: "Show Title", kind: "series", sourceYear: null, month: 12, day: 24,
      sourceURL: `https://thisdayinfiction.com/event/${seriesId}/`,
      tvdbId: 84912, note: "Galentine’s Day · Season 2, Episode 16" },
  ]);
  expect(parseFictionDate(page("December 24", book), "2026-12-24")).toEqual([]);
  expect(() => parseFictionDate(page("December 25", film), "2026-12-24")).toThrow(/unexpected/i);
  expect(() => parseFictionDate(page("December 24", "<article><span>Movie</span></article>"), "2026-12-24"))
    .toThrow(/missing/i);
});

test("publish an allowlisted poster and a short excerpt from the date card", () => {
  const words = Array.from({ length: 30 }, (_, index) => `word${index + 1}`);
  const film = card(filmId, "Movie", "Film (1988)")
    .replace("unused.jpg", "https://image.tmdb.org/t/p/w500/example.jpg")
    .replace("</article>", `<p class="text-sm leading-snug"><em>${words[0]}</em> ${words.slice(1).join(" ")}</p></article>`);
  const series = card(seriesId, "TV Show", "Show")
    .replace("unused.jpg", "https://other.example/poster.jpg");
  const [movie, show] = parseFictionDate(page("December 24", film + series), "2026-12-24");
  expect(movie?.posterUrl).toBe("/api/search/images/radarr?url=https%3A%2F%2Fimage.tmdb.org%2Ft%2Fp%2Fw500%2Fexample.jpg");
  expect(movie?.blurb).toBe(words.slice(0, 24).join(" ") + "…");
  expect(show?.posterUrl).toBeUndefined();
  expect(show?.blurb).toBeUndefined();
});

test("the Festivus series mapping is applied to a prior cached snapshot without fetching again", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "churn-fiction-"));
  try {
    const id = "5235410a-60b4-4c85-a8d9-745778c562f7";
    const date = "2026-12-23";
    await writeFile(path.join(stateDir, "fiction-calendar.json"), JSON.stringify({
      attemptedDate: date,
      snapshot: {
        date, fetchedAt: "2026-12-23T08:00:00Z", events: [{
          id, month: 12, day: 23, kind: "series", title: "Seinfeld",
          sourceYear: 1997, sourceURL: `https://thisdayinfiction.com/event/${id}/`,
        }],
      },
    }));
    const fetchPage = vi.fn<typeof fetch>();
    const calendar = createFictionCalendar({
      stateDir, timeZone: "America/Los_Angeles", now: () => new Date("2026-12-23T18:00:00Z"),
      fetchPage, onWarning: vi.fn(),
    });
    await calendar.refresh();
    expect(fetchPage).not.toHaveBeenCalled();
    expect(calendar.read().snapshot?.events[0]).toMatchObject({ title: "Seinfeld", sourceYear: 1997, tvdbId: 79169 });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("one request per household date across concurrent calls, failures and restarts", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "churn-fiction-"));
  try {
    let now = new Date("2026-12-25T07:59:00Z"); // December 24 in the household.
    const fetchPage = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(page("December 24", card(filmId, "Movie", "Film (1988)")),
        { headers: { "content-type": "text/html" } }))
      .mockResolvedValueOnce(new Response("Offline", { status: 503 }));
    const options = { stateDir, timeZone: "America/Los_Angeles", now: () => now, fetchPage, onWarning: vi.fn() };
    const first = createFictionCalendar(options);
    await Promise.all([first.refresh(), first.refresh()]);
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual(["https://thisdayinfiction.com/date/12/24/"]);
    expect(first.read()).toMatchObject({ status: "ready", date: "2026-12-24", snapshot: { date: "2026-12-24" } });

    const restarted = createFictionCalendar(options);
    await restarted.refresh();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(restarted.read()).toEqual(first.read());

    now = new Date("2026-12-25T08:01:00Z");
    await restarted.refresh();
    const afterFailure = createFictionCalendar(options);
    await afterFailure.refresh();
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([
      "https://thisdayinfiction.com/date/12/24/",
      "https://thisdayinfiction.com/date/12/25/",
    ]);
    expect(afterFailure.read()).toMatchObject({
      status: "stale", date: "2026-12-25", snapshot: { date: "2026-12-24" },
    });
    expect(options.onWarning).toHaveBeenCalledTimes(1);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("a corrupt cache preserves the daily limit and recovers automatically on the following date", async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "churn-fiction-"));
  try {
    const file = path.join(stateDir, "fiction-calendar.json");
    let now = new Date("2026-12-24T18:00:00Z");
    await writeFile(file, "{");
    await utimes(file, now, now);
    const fetchPage = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(page("December 25", card(filmId, "Movie", "Film (1988)")), {
        headers: { "content-type": "text/html" },
      }),
    );
    const onWarning = vi.fn();
    const calendar = createFictionCalendar({ stateDir, timeZone: "UTC", now: () => now, fetchPage, onWarning });
    await calendar.refresh();
    expect(fetchPage).not.toHaveBeenCalled();
    expect(calendar.read()).toMatchObject({ status: "unavailable", date: "2026-12-24" });

    now = new Date("2026-12-25T18:00:00Z");
    await calendar.refresh();
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(calendar.read()).toMatchObject({ status: "ready", date: "2026-12-25" });
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("the calendar is opt-in and validates its household time zone", async () => {
  const serverDir = await mkdtemp(path.join(tmpdir(), "churn-fiction-config-"));
  try {
    const options = { serverDir, readDotEnv: false, detectLan: () => undefined };
    expect(loadConfig({ ...options, env: {} }).fictionTimeZone).toBeUndefined();
    expect(loadConfig({ ...options, env: { CHURN_FICTION_TIME_ZONE: "America/Los_Angeles" } }).fictionTimeZone)
      .toBe("America/Los_Angeles");
    expect(() => loadConfig({ ...options, env: { CHURN_FICTION_TIME_ZONE: "Pacific/Oops" } }))
      .toThrow(/CHURN_FICTION_TIME_ZONE/);
  } finally {
    await rm(serverDir, { recursive: true, force: true });
  }
});
