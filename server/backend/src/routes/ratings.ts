import type { FastifyInstance } from "fastify";

import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { ConnectionStore } from "../connections.js";
import { ApiError } from "../errors.js";
import type { FilmIdeas, FoundIdea } from "../film-ideas.js";
import { metadataCollection, metadataMovies } from "../radarr-metadata.js";
import type { RatingsService } from "../ratings.js";
import { isMovieAvailable, mapMovieResource } from "../search.js";
import type { FilmIdeasResponse } from "../types.js";
import type { FilmIdea } from "../upstream/claude.js";
import { createArrClient } from "../upstream/servarr.js";

/** Scores and reviews for a title, and films to watch after it. */
export function registerRatingsRoutes(
  app: FastifyInstance,
  config: AppConfig,
  { ratings, ideas, connections }: { ratings: RatingsService; ideas: FilmIdeas; connections: ConnectionStore },
): void {
  app.get<{ Params: { kind: string; tmdbId: string } }>("/api/ratings/:kind/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAuth(request);
    const { kind } = request.params;
    if (kind !== "movie" && kind !== "show") throw new ApiError(404, "not_found", "Ratings are for a movie or a show");
    return ratings.get(kind, parseTmdbId(request.params.tmdbId));
  });

  app.get<{ Params: { tmdbId: string } }>("/api/film-ideas/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAuth(request);
    const tmdbId = parseTmdbId(request.params.tmdbId);
    if (!connections.claude()?.enabled) return { state: "off", ideas: [] } satisfies FilmIdeasResponse;
    const kept = ideas.kept(tmdbId);
    return kept ? respond("ok", kept) : ({ state: "ready", ideas: [] } satisfies FilmIdeasResponse);
  });

  app.post<{ Params: { tmdbId: string } }>("/api/film-ideas/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAuth(request);
    const tmdbId = parseTmdbId(request.params.tmdbId);
    const film = (await metadataMovies([tmdbId], config.requestTimeoutMs)).movies.get(tmdbId);
    if (!film?.title) throw new ApiError(404, "movie_not_found", "Could not find that movie");
    const series = new Set((await metadataCollection(tmdbId, config.requestTimeoutMs))?.parts.map((part) => part.tmdbId));
    const answer = await ideas.ask({ tmdbId, title: film.title, year: film.year }, async (idea) => {
      const found = await find(idea);
      // "More in the series" has its own row.
      return found !== null && series.has(found) ? null : found;
    });
    return respond(answer.state, answer.ideas);
  });

  /** The film an idea means: the same title, within a year, as release dates differ by country. */
  async function find(idea: FilmIdea): Promise<number | null> {
    const client = createArrClient("radarr", config.services.radarr, Math.max(config.requestTimeoutMs, config.searchTimeoutMs));
    const results = await client.lookupMovie(`${idea.title} ${idea.year}`);
    const wanted = simplify(idea.title);
    const match = results
      .filter((movie) => movie.tmdbId && Math.abs((movie.year ?? 0) - idea.year) <= 1 &&
        movie.title !== undefined && simplify(movie.title) === wanted)
      .sort((a, b) => Math.abs(a.year! - idea.year) - Math.abs(b.year! - idea.year))[0];
    return match?.tmdbId ?? null;
  }

  async function respond(state: FilmIdeasResponse["state"], found: FoundIdea[]): Promise<FilmIdeasResponse> {
    if (!found.length) return { state, ideas: [] };
    const [{ movies }, library] = await Promise.all([
      metadataMovies(found.map((idea) => idea.tmdbId), config.requestTimeoutMs),
      createArrClient("radarr", config.services.radarr, config.requestTimeoutMs).listMovies().catch(() => null),
    ]);
    const owned = library && new Map(library.map((movie) => [movie.tmdbId, movie]));
    return {
      state,
      ideas: found.flatMap(({ tmdbId, reason }) => {
        const mine = owned?.get(tmdbId);
        const movie = mine ?? movies.get(tmdbId);
        const result = movie && mapMovieResource(movie, owned ? mine !== undefined : null, mine ? isMovieAvailable(mine) : undefined);
        return result ? [{ reason, result: mine?.id ? { ...result, radarrId: mine.id } : result }] : [];
      }),
    };
  }
}

function simplify(title: string): string {
  return title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/&/g, "and")
    .replace(/^(the|a|an)\s+/, "").replace(/[^\p{L}\p{N}]/gu, "");
}

function parseTmdbId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, "invalid_tmdb_id", "tmdbId must be a positive integer");
  }
  return id;
}
