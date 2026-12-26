import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import { ApiError } from "../errors.js";
import { metadataMovies } from "../radarr-metadata.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import type { SearchResult } from "../schemas/search.js";
import { DirectorsResponse, StoriesResponse, type StoryFile, StoryResponse } from "../schemas/stories.js";
import { isMovieAvailable, mapMovieResource } from "../search.js";
import { createStoryStore, storyBlocks, storyImage, storyMovies } from "../stories.js";
import { createArrClient, type ServarrMovieResource } from "../upstream/servarr.js";

const Params = Type.Object({ id: Type.String() });

export function registerStoryRoutes(app: FastifyInstance, config: AppConfig): void {
  const store = createStoryStore({
    directory: config.storiesDir,
    onWarning: (message) => app.log.warn(message),
  });
  const api = app.withTypeProvider<TypeBoxTypeProvider>();
  const tags = ["Discovery"];

  api.get("/api/stories", {
    schema: {
      operationId: "listStories",
      tags,
      summary: "List the stories",
      response: { 200: ref(StoriesResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const stories = await store.list();
    const { art } = await metadataMovies(
      stories.flatMap(({ story }) => (story.hero?.movie && !story.hero.url ? [story.hero.movie] : [])),
      config.requestTimeoutMs,
    );
    return {
      stories: stories.map(({ id, story }) => {
        const imageUrl = heroOf(story, art);
        return {
          id,
          title: story.title,
          ...(story.kicker ? { kicker: story.kicker } : {}),
          ...(story.subtitle ? { subtitle: story.subtitle } : {}),
          ...(imageUrl ? { imageUrl } : {}),
        };
      }),
    };
  });

  api.get("/api/directors", {
    schema: {
      operationId: "listDirectors",
      tags,
      summary: "List the directors with a story",
      response: { 200: ref(DirectorsResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    return {
      directors: (await store.directors()).map(({ id, story }) => {
        const imageUrl = storyImage(story.director?.portrait);
        return {
          id,
          title: story.title,
          ...(story.subtitle ? { subtitle: story.subtitle } : {}),
          ...(imageUrl ? { imageUrl } : {}),
        };
      }),
    };
  });

  api.get("/api/stories/:id", {
    schema: {
      operationId: "getStory",
      tags,
      summary: "Get a story with its movies",
      params: Params,
      response: { 200: ref(StoryResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("cache-control", "private, no-store");
    const story = await store.get(request.params.id);
    if (!story) throw new ApiError(404, "story_not_found", "That story isn't here any more");
    const { shown, linked } = storyMovies(story);
    const pictured = [story.hero, ...story.blocks.filter((block) => block.type === "image")]
      .flatMap((picture) => (picture?.movie && !picture.url ? [picture.movie] : []));
    const wanted = [...new Set([...shown, ...linked])];
    const [{ movies, art }, owned] = await Promise.all([
      metadataMovies([...new Set([...wanted, ...pictured])], config.requestTimeoutMs),
      ownedMovies(config),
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
      id: request.params.id,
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
  });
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
