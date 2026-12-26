import { mapMovieResource } from "./search.js";
import type { SearchResult } from "./types.js";
import type { JellyfinItem } from "./upstream/jellyfin.js";
import type { ServarrRecommendedMovie } from "./upstream/servarr.js";
import type { Verdict, YourRating } from "./your-ratings.js";

/** How many recommendations the page shows. */
export const RECOMMENDATION_LIMIT = 18;

/** A movie that counts as a signal for what this person likes. */
export interface TasteSignal {
  genres: string[];
  /** 0 when only in the library, otherwise how many times it was played. */
  playCount: number;
  /** Marked as a favourite in churn, which outweighs any play count. */
  favorite?: boolean;
  /** What they said about it, which outweighs everything else. */
  verdict?: Verdict;
}

/**
 * A suggestion, and how many of the movies this person loved, and how many they
 * disliked, suggested it.
 */
export interface Candidate {
  movie: ServarrRecommendedMovie;
  favoriteSeeds: number;
  dislikedSeeds?: number;
}

/**
 * The signed-in person's movies from Jellyfin, as taste signals, with what they
 * said about them. Jellyfin is the only record of what anyone watched or marked
 * as a favourite, so both come from its per-user `UserData`, never from a
 * churn-side history. Ratings of shows, and of movies no longer in the library,
 * count too.
 */
export function tasteSignals(items: JellyfinItem[], ratings: YourRating[] = []): TasteSignal[] {
  const rated = ratings.filter((rating) => rating.verdict !== undefined);
  const movies = new Map(rated.filter(({ kind }) => kind === "movie").map((rating) => [rating.tmdbId, rating]));
  const counted = new Set<YourRating>();
  const signals: TasteSignal[] = items
    .filter((item) => item.Type === "Movie")
    .map((item) => {
      const rating = movies.get(Number(item.ProviderIds?.Tmdb));
      if (rating) counted.add(rating);
      return {
        genres: item.Genres ?? [],
        playCount: item.UserData?.Played ? Math.max(1, item.UserData.PlayCount ?? 1) : 0,
        ...(item.UserData?.IsFavorite ? { favorite: true } : {}),
        ...(rating ? { verdict: rating.verdict } : {}),
      };
    });
  for (const rating of rated) {
    if (!counted.has(rating)) signals.push({ genres: rating.genres, playCount: 0, verdict: rating.verdict });
  }
  return signals;
}

/**
 * What a rating is worth to a title's genres. Loving something counts like a
 * favourite and liking it as much as watching it again and again. Disliking it
 * takes a little away, so one bad movie can't bury a genre.
 */
const VERDICT_WEIGHT: Record<Verdict, number> = { loved: 6, liked: 5, disliked: -1 };

/**
 * How much each genre is worth for this person. A rating says it outright.
 * Without one, a favourite counts most, a
 * played movie three times one that is only in the library, and replays add a
 * little more, capped so one movie cannot drown out the rest.
 */
export function genreWeights(signals: TasteSignal[]): Map<string, number> {
  const weights = new Map<string, number>();
  for (const signal of signals) {
    const weight = signal.verdict
      ? VERDICT_WEIGHT[signal.verdict]
      : signal.favorite
      ? 6
      : signal.playCount > 0
        ? 3 + Math.min(signal.playCount - 1, 2)
        : 1;
    for (const genre of signal.genres) {
      const key = genre.toLowerCase();
      weights.set(key, (weights.get(key) ?? 0) + weight);
    }
  }
  return weights;
}

/** The most a genre is worth for what is in the library and was played. */
const HABIT_LIMIT = 10;
/** The most a genre gains from ratings once the library is big. */
const OPINION_LIMIT = 5;
/** What a loved movie adds to its genres then. */
const LOVED_IN_A_BIG_LIBRARY = 1;

/**
 * Genre weights that leave ratings a say. The weights add up over the library,
 * so in one of hundreds of movies a common genre reached hundreds of points and
 * no rating could be noticed. What was played and kept is scaled down to a
 * fixed range, and ratings are added to it. A small library stays as it is.
 */
function balancedGenreWeights(signals: TasteSignal[]): Map<string, number> {
  const habit = genreWeights(signals.filter((signal) => !signal.verdict));
  const opinion = genreWeights(signals.filter((signal) => signal.verdict));
  const largest = (weights: Map<string, number>) => Math.max(1, ...[...weights.values()].map(Math.abs));
  const habitScale = Math.min(1, HABIT_LIMIT / largest(habit));
  const opinionScale = Math.max(
    habitScale,
    Math.min(LOVED_IN_A_BIG_LIBRARY / VERDICT_WEIGHT.loved, OPINION_LIMIT / largest(opinion)),
  );
  const weights = new Map([...habit].map(([genre, weight]) => [genre, weight * habitScale]));
  for (const [genre, weight] of opinion) {
    weights.set(genre, (weights.get(genre) ?? 0) + weight * opinionScale);
  }
  return weights;
}

/** A suggestion a favourite led to is worth this much per favourite. */
const FAVORITE_SEED_BONUS = 4;
/** One a disliked movie led to loses this much, less than a loved one adds. */
const DISLIKED_SEED_PENALTY = 2;

/**
 * Turn suggestions into search-result cards, best match first.
 *
 * Radarr does not say which library movie a suggestion came from and returns
 * them unordered, so the order is churn's: the share of a suggestion's genres
 * this person has played, kept or favourited, plus a bonus for each favourite
 * that suggested it, less a little for each disliked movie that did, then
 * rating. Movies Radarr has or excludes, and ones the person has already given
 * an opinion of, are dropped.
 */
export function rankRecommendations(
  candidates: Candidate[],
  signals: TasteSignal[],
  options: { favoriteIds?: Set<number>; limit?: number } = {},
): SearchResult[] {
  const limit = options.limit ?? RECOMMENDATION_LIMIT;
  const favoriteIds = options.favoriteIds ?? new Set<number>();
  const weights = balancedGenreWeights(signals);
  const seen = new Set<number>();
  const scored: Array<{ result: SearchResult; score: number; rating: number }> = [];
  for (const { movie, favoriteSeeds, dislikedSeeds = 0 } of candidates) {
    const id = movie.tmdbId;
    if (movie.isExisting || movie.isExcluded || !id || seen.has(id) || favoriteIds.has(id)) {
      continue;
    }
    const result = mapMovieResource(movie, false);
    if (!result) {
      continue;
    }
    seen.add(id);
    const genres = movie.genres ?? [];
    const genreScore =
      genres.length === 0
        ? 0
        : genres.reduce((sum, genre) => sum + (weights.get(genre.toLowerCase()) ?? 0), 0) /
          genres.length;
    scored.push({
      result,
      score: genreScore + favoriteSeeds * FAVORITE_SEED_BONUS - dislikedSeeds * DISLIKED_SEED_PENALTY,
      rating: result.rating ?? 0,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.rating - a.rating);
  return scored.slice(0, limit).map((entry) => entry.result);
}
