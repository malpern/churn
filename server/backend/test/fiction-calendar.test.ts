import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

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
      sourceURL: `https://thisdayinfiction.com/event/${filmId}/` },
    { id: seriesId, title: "Show Title", kind: "series", sourceYear: null, month: 12, day: 24,
      sourceURL: `https://thisdayinfiction.com/event/${seriesId}/` },
  ]);
  expect(parseFictionDate(page("December 24", book), "2026-12-24")).toEqual([]);
  expect(() => parseFictionDate(page("December 25", film), "2026-12-24")).toThrow(/unexpected/i);
  expect(() => parseFictionDate(page("December 24", "<article><span>Movie</span></article>"), "2026-12-24"))
    .toThrow(/missing/i);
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
