import { afterEach, describe, expect, it, vi } from "vitest";

import { mapChapters, mapPlaybackItem } from "../src/playback.js";
import { createJellyfinClient } from "../src/upstream/jellyfin.js";

const SECOND = 10_000_000;
const runtime = 120 * SECOND;

describe("mapChapters", () => {
  it("keeps ordered chapters, trims names, and drops blank ones", () => {
    expect(
      mapChapters(
        [
          { StartPositionTicks: 60 * SECOND, Name: "  The Proof " },
          { StartPositionTicks: 430_000, Name: "" },
          { StartPositionTicks: 90 * SECOND, Name: null },
        ],
        runtime,
      ),
    ).toEqual([
      { startTicks: 430_000 },
      { startTicks: 60 * SECOND, name: "The Proof" },
      { startTicks: 90 * SECOND },
    ]);
  });

  it("drops marks outside the runtime, malformed ones, and near duplicates", () => {
    expect(
      mapChapters(
        [
          { StartPositionTicks: 0, Name: "A" },
          { StartPositionTicks: SECOND / 2, Name: "Same moment" },
          { StartPositionTicks: -5, Name: "Negative" },
          { Name: "No start" },
          { StartPositionTicks: Number.NaN },
          { StartPositionTicks: 30 * SECOND, Name: "B" },
          { StartPositionTicks: runtime - SECOND / 2, Name: "At the very end" },
          { StartPositionTicks: runtime + SECOND, Name: "Past the end" },
        ],
        runtime,
      ),
    ).toEqual([
      { startTicks: 0, name: "A" },
      { startTicks: 30 * SECOND, name: "B" },
    ]);
  });

  it("gives nothing for fewer than two usable chapters", () => {
    expect(mapChapters(undefined, runtime)).toBeUndefined();
    expect(mapChapters([], runtime)).toBeUndefined();
    expect(mapChapters([{ StartPositionTicks: 0, Name: "Only" }], runtime)).toBeUndefined();
  });

  it("works without a known runtime", () => {
    expect(
      mapChapters([{ StartPositionTicks: 0 }, { StartPositionTicks: 99_999 * SECOND }], undefined),
    ).toEqual([{ startTicks: 0 }, { startTicks: 99_999 * SECOND }]);
  });
});

describe("mapPlaybackItem chapters", () => {
  it("adds chapters only when the item has usable ones", () => {
    const base = { Id: "m1", Name: "A Beautiful Mind", Type: "Movie", RunTimeTicks: runtime };
    const withChapters = mapPlaybackItem(
      { ...base, Chapters: [{ StartPositionTicks: 0 }, { StartPositionTicks: 50 * SECOND, Name: "Princeton" }] },
      undefined,
      undefined,
      "/x",
    );
    expect(withChapters?.chapters).toEqual([{ startTicks: 0 }, { startTicks: 50 * SECOND, name: "Princeton" }]);
    const without = mapPlaybackItem(base, undefined, undefined, "/x");
    expect(without && "chapters" in without).toBe(false);
  });
});

describe("getItem extra fields", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks Jellyfin for the extra fields alongside the usual ones", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(JSON.stringify({ Id: "m1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const client = createJellyfinClient(
      { id: "jellyfin" as const, name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "k" },
      500,
      "token",
    );
    await client.getItem("m1", "u1", ["Chapters"]);
    const fields = new URL(urls[0] as string).searchParams.get("Fields")?.split(",") ?? [];
    expect(fields).toContain("Chapters");
    expect(fields).toContain("Overview");
  });
});
