import type { FastifyInstance } from "fastify";

import { requireAuth } from "../auth.js";
import { ApiError } from "../errors.js";
import type { YourRatingsResponse } from "../types.js";
import { VERDICTS, type RatedKind, type RatedTitle, type Verdict, type YourRatingStore } from "../your-ratings.js";

type Params = { kind: string; tmdbId: string };

/** What the signed-in person thought of what they watched. Every answer is their whole list. */
export function registerYourRatingRoutes(app: FastifyInstance, store: YourRatingStore): void {
  const answer = (userId: string): YourRatingsResponse => ({
    ratings: store.list(userId).map(({ kind, tmdbId, verdict }) => ({ kind, tmdbId, ...(verdict ? { verdict } : {}) })),
  });

  app.get("/api/your-ratings", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return answer(requireAuth(request).user.id);
  });

  app.put<{ Params: Params; Body: unknown }>("/api/your-ratings/:kind/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { user } = requireAuth(request);
    const verdict = (request.body as { verdict?: unknown } | null)?.verdict;
    if (!VERDICTS.includes(verdict as Verdict)) {
      throw new ApiError(400, "invalid_verdict", `verdict must be one of ${VERDICTS.join(", ")}`);
    }
    await store.rate(user.id, parseTitle(request.params, request.body), verdict as Verdict);
    return answer(user.id);
  });

  app.delete<{ Params: Params }>("/api/your-ratings/:kind/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { user } = requireAuth(request);
    const { kind, tmdbId } = parseParams(request.params);
    await store.clear(user.id, kind, tmdbId);
    return answer(user.id);
  });

  app.post<{ Params: Params; Body: unknown }>("/api/your-ratings/:kind/:tmdbId/asked", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { user } = requireAuth(request);
    await store.asked(user.id, parseTitle(request.params, request.body));
    return answer(user.id);
  });
}

function parseParams(params: Params): { kind: RatedKind; tmdbId: number } {
  const { kind } = params;
  if (kind !== "movie" && kind !== "show") throw new ApiError(404, "not_found", "Rate a movie or a show");
  const tmdbId = Number(params.tmdbId);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) {
    throw new ApiError(400, "invalid_tmdb_id", "tmdbId must be a positive integer");
  }
  return { kind, tmdbId };
}

function parseTitle(params: Params, body: unknown): RatedTitle {
  const value = (body ?? {}) as Record<string, unknown>;
  const title = typeof value.title === "string" ? value.title.trim().slice(0, 200) : "";
  if (!title) throw new ApiError(400, "invalid_body", "title is required");
  const genres = Array.isArray(value.genres)
    ? value.genres
        .filter((genre): genre is string => typeof genre === "string")
        .map((genre) => genre.trim().slice(0, 40))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  return {
    ...parseParams(params),
    title,
    ...(typeof value.year === "number" && Number.isSafeInteger(value.year) ? { year: value.year } : {}),
    genres,
  };
}
