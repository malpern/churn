import { describe, expect, it } from "vitest";

import type { LibraryItem, PlaybackItem } from "@/api/types";

import { askAbout, ratedTitle, ratingOf } from "./your-rating";

const item = (more: object) => ({ id: "e8", type: "Episode", name: "The Bear", seriesId: "s1", seriesName: "The Bear", seasonNumber: 1, ...more }) as PlaybackItem;

describe("askAbout", () => {
  it("asks about a movie, and about the show at the end of a season", () => {
    expect(askAbout({ id: "m1", type: "Movie", name: "Yojimbo" } as PlaybackItem)).toEqual({ itemId: "m1", name: "Yojimbo" });
    expect(askAbout(item({}))).toEqual({ itemId: "s1", name: "The Bear" });
    expect(askAbout(item({ nextEpisode: { seasonNumber: 2 } }))).toEqual({ itemId: "s1", name: "The Bear" });
  });

  it("asks nothing in the middle of a season, or after a special", () => {
    expect(askAbout(item({ nextEpisode: { seasonNumber: 1 } }))).toBeUndefined();
    expect(askAbout(item({ seasonNumber: 0 }))).toBeUndefined();
    // The newest episode of a season that is still airing.
    expect(askAbout(item({ seasonContinues: true }))).toBeUndefined();
  });
});

describe("ratedTitle", () => {
  const library = [
    { id: "m1", type: "Movie", name: "Yojimbo", tmdbId: 11878, genres: ["Western"] },
    { id: "s1", type: "Series", name: "The Bear", tmdbId: 11878 },
    { id: "m2", type: "Movie", name: "Home video" },
  ] as LibraryItem[];

  it("keeps a movie and a show with the same number apart", () => {
    const ratings = [{ kind: "show" as const, tmdbId: 11878, verdict: "loved" as const }];
    expect(ratingOf(ratings, ratedTitle(library, "s1")!)?.verdict).toBe("loved");
    expect(ratingOf(ratings, ratedTitle(library, "m1")!)).toBeUndefined();
  });

  it("leaves out what churn can't identify", () => {
    expect(ratedTitle(library, "m2")).toBeUndefined();
    expect(ratedTitle(undefined, "m1")).toBeUndefined();
  });
});
