import type { FastifyInstance } from "fastify";

import { requireAuth, type AuthContext } from "../auth.js";
import type { AppConfig } from "../config.js";
import { ApiError } from "../errors.js";
import { NEXT_UP_FETCH_LIMIT, PLAYED_FETCH_LIMIT } from "../resume.js";
import type { SearchResult, WatchLaterResponse } from "../types.js";
import { createJellyfinClient, mapJellyfinItem, type JellyfinItem } from "../upstream/jellyfin.js";
import { savedKey, type SavedKind, type SavedTitle, type WatchLaterStore } from "../watch-later.js";

type Params = { kind: string; id: string };

/** What the signed-in person means to watch. Every answer is their whole list, newest first. */
export function registerWatchLaterRoutes(app: FastifyInstance, config: AppConfig, store: WatchLaterStore): void {
  async function answer(auth: AuthContext): Promise<WatchLaterResponse> {
    const userId = auth.user.id;
    const saved = store.list(userId);
    if (saved.length === 0) return { items: [] };
    const library = await loadLibrary(config, auth, saved.some((title) => title.kind === "series"));
    const done = library ? saved.filter((title) => library.watchedSince(title)) : [];
    if (done.length > 0) await store.watched(userId, done);
    return { items: saved.filter((title) => !done.includes(title)).map((title) => describe(title, library)) };
  }

  app.get("/api/watch-later", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return answer(requireAuth(request));
  });

  app.put<{ Params: Params; Body: unknown }>("/api/watch-later/:kind/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    await store.save(auth.user.id, parseTitle(request.params, request.body));
    return answer(auth);
  });

  app.delete<{ Params: Params }>("/api/watch-later/:kind/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    const { kind, id } = parseParams(request.params);
    await store.remove(auth.user.id, kind, id);
    return answer(auth);
  });
}

interface OwnedTitles {
  image(title: SavedTitle): string | undefined;
  has(title: SavedTitle): boolean;
  /** A movie finished, or a series with an episode begun, after it was saved. Saving something
   * already seen means seeing it again, so what came before doesn't count. */
  watchedSince(title: SavedTitle): boolean;
}

/** Undefined when Jellyfin can't say: the list still shows, and nothing leaves it. */
async function loadLibrary(config: AppConfig, auth: AuthContext, series: boolean): Promise<OwnedTitles | undefined> {
  const client = createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs, auth.accessToken, {
    deviceId: auth.deviceId,
  });
  const userId = auth.user.id;
  try {
    const [items, begun, finished] = await Promise.all([
      client.listLibrary(userId),
      series ? client.listResumeItems(userId, NEXT_UP_FETCH_LIMIT) : [],
      series ? client.listPlayedEpisodes(userId, PLAYED_FETCH_LIMIT) : [],
    ]);
    const owned = new Map<string, { item: JellyfinItem; imageUrl?: string }>();
    for (const item of items) {
      const mapped = mapJellyfinItem(item);
      const id = mapped?.type === "Movie" ? mapped.tmdbId : mapped?.tvdbId;
      if (!mapped || id === undefined) continue;
      owned.set(savedKey({ kind: mapped.type === "Movie" ? "movie" : "series", id }), { item, imageUrl: mapped.imageUrl });
    }
    const episodes = [...begun, ...finished];
    const after = (played: string | undefined, saved: string) =>
      played !== undefined && Date.parse(played) > Date.parse(saved);
    return {
      has: (title) => owned.has(savedKey(title)),
      image: (title) => owned.get(savedKey(title))?.imageUrl,
      watchedSince: (title) => {
        const item = owned.get(savedKey(title))?.item;
        if (!item) return false;
        if (title.kind === "movie") {
          return item.UserData?.Played === true && after(item.UserData.LastPlayedDate, title.savedAt);
        }
        return episodes.some((episode) =>
          episode.SeriesId === item.Id && after(episode.UserData?.LastPlayedDate, title.savedAt));
      },
    };
  } catch {
    return undefined;
  }
}

/** As a search result, so every screen that shows one can show this. */
function describe(title: SavedTitle, library: OwnedTitles | undefined): SearchResult {
  const movie = title.kind === "movie";
  const owned = library ? library.has(title) : null;
  return {
    key: savedKey(title),
    kind: title.kind,
    service: movie ? "radarr" : "sonarr",
    title: title.title,
    year: title.year,
    overview: title.overview,
    tmdbId: movie ? title.id : title.tmdbId,
    tvdbId: movie ? undefined : title.id,
    imageUrl: library?.image(title) ?? title.imageUrl,
    inLibrary: owned,
    available: owned ?? undefined,
  };
}

function parseParams(params: Params): { kind: SavedKind; id: number } {
  const { kind } = params;
  if (kind !== "movie" && kind !== "series") throw new ApiError(404, "not_found", "Save a movie or a series");
  const id = Number(params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, "invalid_id", "id must be a positive integer");
  }
  return { kind, id };
}

function parseTitle(params: Params, body: unknown): Omit<SavedTitle, "savedAt"> {
  const value = (body ?? {}) as Record<string, unknown>;
  const text = (field: string, limit: number) => {
    const given = value[field];
    return typeof given === "string" ? given.trim().slice(0, limit) || undefined : undefined;
  };
  const integer = (field: string) => {
    const given = value[field];
    return typeof given === "number" && Number.isSafeInteger(given) && given > 0 ? given : undefined;
  };
  const title = text("title", 200);
  if (!title) throw new ApiError(400, "invalid_body", "title is required");
  // Only pictures this server serves, so a saved title never sends a device elsewhere.
  const image = text("imageUrl", 2_000);
  return {
    ...parseParams(params),
    title,
    tmdbId: integer("tmdbId"),
    year: integer("year"),
    overview: text("overview", 2_000),
    imageUrl: image?.startsWith("/api/") ? image : undefined,
  };
}
