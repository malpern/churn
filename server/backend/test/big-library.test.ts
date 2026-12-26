import { describe, expect, it } from "vitest";

import { rankRecommendations, type Candidate, type TasteSignal } from "../src/recommendations.js";

/** In a real library of hundreds, a vote must still be heard. */
describe("ratings in a big library", () => {
  const library: TasteSignal[] = [
    ...Array.from({ length: 300 }, (_, i) => ({ genres: ["Drama"], playCount: i % 3 === 0 ? 1 : 0 })),
    ...Array.from({ length: 200 }, () => ({ genres: ["Comedy"], playCount: 0 })),
    ...Array.from({ length: 150 }, (_, i) => ({ genres: ["Western"], playCount: i % 3 === 0 ? 1 : 0 })),
  ];
  const suggestion = (tmdbId: number, genre: string, seeds: Partial<Candidate> = {}): Candidate => ({
    movie: { tmdbId, title: `${genre} ${tmdbId}`, year: 2000, genres: [genre] },
    favoriteSeeds: 0,
    ...seeds,
  });
  const order = (candidates: Candidate[], rated: TasteSignal[] = []) =>
    rankRecommendations(candidates, [...library, ...rated]).map((movie) => movie.tmdbId);

  it("puts a film a loved one led to above films that only share a common genre", () => {
    expect(order([suggestion(1, "Comedy"), suggestion(2, "Drama"), suggestion(3, "Western", { favoriteSeeds: 2 })])[0]).toBe(3);
  });

  it("puts a film a disliked one led to below others of a genre watched nearly as much", () => {
    expect(order([suggestion(1, "Western", { dislikedSeeds: 1 }), suggestion(2, "Comedy")])).toEqual([2, 1]);
  });

  it("lifts a genre after a couple of loved films, but one dislike doesn't bury one", () => {
    const candidates = [suggestion(1, "Western"), suggestion(2, "Comedy")];
    const rated = (genre: string, verdict: "loved" | "disliked"): TasteSignal => ({ genres: [genre], playCount: 1, verdict });
    expect(order(candidates)).toEqual([1, 2]);
    expect(order(candidates, [rated("Comedy", "loved"), rated("Comedy", "loved")])).toEqual([2, 1]);
    expect(order(candidates, [rated("Western", "disliked")])).toEqual([1, 2]);
  });
});
