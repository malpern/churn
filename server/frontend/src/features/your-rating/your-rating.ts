import type { LibraryItem, PlaybackItem, YourRatingsResponse } from "@/api/types";

export type Rating = YourRatingsResponse["ratings"][number];
export type Verdict = NonNullable<Rating["verdict"]>;
export interface RatedTitle {
  kind: Rating["kind"];
  tmdbId: number;
  title: string;
  year?: number;
  genres?: string[];
}

export const CHOICES: ReadonlyArray<{ verdict: Verdict; label: string }> = [
  { verdict: "disliked", label: "Not for me" },
  { verdict: "liked", label: "I liked it" },
  { verdict: "loved", label: "I loved it" },
];

/** A library title as churn rates it; undefined when it isn't matched to TMDB. */
export function ratedTitle(items: LibraryItem[] | undefined, itemId: string): RatedTitle | undefined {
  const item = items?.find((entry) => entry.id === itemId);
  if (!item?.tmdbId) return undefined;
  const { tmdbId, name: title, year, genres } = item;
  return { kind: item.type === "Movie" ? "movie" : "show", tmdbId, title, year, genres };
}

export function ratingOf(ratings: Rating[] | undefined, title: RatedTitle): Rating | undefined {
  return ratings?.find((entry) => entry.kind === title.kind && entry.tmdbId === title.tmdbId);
}

/**
 * What to ask about once `item` has played to its end: the movie, or the show
 * when this was its season's last episode. Otherwise nothing.
 */
export function askAbout(item: PlaybackItem): { itemId: string; name: string } | undefined {
  if (item.type === "Movie") return { itemId: item.id, name: item.name };
  if (item.type !== "Episode" || !item.seriesId) return undefined;
  // Specials aren't a season anyone finishes.
  if (!item.seasonNumber || item.seasonContinues || item.nextEpisode?.seasonNumber === item.seasonNumber) return undefined;
  return { itemId: item.seriesId, name: item.seriesName ?? item.name };
}
