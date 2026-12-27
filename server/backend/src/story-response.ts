import type { AppConfig } from "./config.js";
import { metadataMovies } from "./radarr-metadata.js";
import type { SearchResult } from "./schemas/search.js";
import type { StoryFile, StoryResponse, StorySummary } from "./schemas/stories.js";
import { isMovieAvailable, mapMovieResource } from "./search.js";
import { knownFilms, storyBlocks, storyImage, storyMovies, type StoredStory } from "./stories.js";
import { createArrClient, type ServarrMovieResource } from "./upstream/servarr.js";

/** What a card for each story shows. */
export async function summarizeStories(config: AppConfig, stories: StoredStory[]): Promise<StorySummary[]> {
  const { art } = await metadataMovies(
    stories.flatMap(({ story }) => (story.hero?.movie && !story.hero.url ? [story.hero.movie] : [])),
    config.requestTimeoutMs,
  );
  return stories.map(({ id, story }) => {
    const imageUrl = heroOf(story, art);
    const films = knownFilms((story.guide ?? story.director)?.films);
    return {
      id,
      title: story.title,
      ...(story.kicker ? { kicker: story.kicker } : {}),
      ...(story.subtitle ? { subtitle: story.subtitle } : {}),
      ...(imageUrl ? { imageUrl } : {}),
      ...(films.length ? { films } : {}),
    };
  });
}

/** A story as clients get it: with its movies, and which of them the household has. */
export async function describeStory(config: AppConfig, id: string, story: StoryFile): Promise<StoryResponse> {
  const { shown, linked } = storyMovies(story);
  const pictured = [story.hero, ...story.blocks.filter((block) => block.type === "image")]
    .flatMap((picture) => (picture?.movie && !picture.url ? [picture.movie] : []));
  const wanted = [...new Set([...shown, ...linked])];
  const [{ movies, art }, owned] = await Promise.all([
    metadataMovies([...new Set([...wanted, ...pictured])], config.requestTimeoutMs),
    wanted.length ? ownedMovies(config) : new Map<number, ServarrMovieResource>(),
  ]);
  const titles = new Map<number, SearchResult>();
  for (const id of wanted) {
    const mine = owned?.get(id);
    const movie = movies.get(id) ?? mine;
    const result = movie && mapMovieResource(
      movie,
      owned ? mine !== undefined : null,
      mine ? isMovieAvailable(mine) : undefined,
    );
    if (result) titles.set(id, mine?.id ? { ...result, radarrId: mine.id } : result);
  }
  const imageUrl = heroOf(story, art);
  return {
    id,
    title: story.title,
    ...(story.kicker ? { kicker: story.kicker } : {}),
    ...(story.subtitle ? { subtitle: story.subtitle } : {}),
    ...(story.byline ? { byline: story.byline } : {}),
    ...(story.source ? { source: story.source } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(imageUrl && story.hero?.caption ? { imageCaption: story.hero.caption } : {}),
    ...(story.director ? { director: true } : {}),
    blocks: storyBlocks(story, (id) => titles.has(id), (id) => art.get(id)),
    titles: [...titles.values()],
    mentioned: linked.filter((id) => titles.has(id) && !shown.includes(id)).map((id) => `movie:${id}`),
    libraryState: owned ? "ok" as const : "unavailable" as const,
  };
}

function heroOf(story: StoryFile, art: Map<number, string>): string | undefined {
  return storyImage(story.hero?.url ?? (story.hero?.movie ? art.get(story.hero.movie) : undefined));
}

/** The household's movies by TMDB id, or null when Radarr can't say. */
async function ownedMovies(config: AppConfig): Promise<Map<number, ServarrMovieResource> | null> {
  if (!config.services.radarr.apiKey) return null;
  try {
    const library = await createArrClient("radarr", config.services.radarr, config.requestTimeoutMs).listMovies();
    return new Map(library.flatMap((movie) => (movie.tmdbId ? [[movie.tmdbId, movie] as const] : [])));
  } catch {
    return null;
  }
}
