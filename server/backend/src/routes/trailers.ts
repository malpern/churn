import { createReadStream } from "node:fs";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import type { ConnectionStore } from "../connections.js";
import { ApiError } from "../errors.js";
import { metadataTrailer } from "../radarr-metadata.js";
import type { TmdbKeyStore } from "../tmdb-key.js";
import { YOUTUBE_ID, youtubeId, type TrailerFiles } from "../trailers.js";
import type { TrailerResponse } from "../types.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";
import { tmdbTrailer } from "../upstream/tmdb.js";

interface Title {
  Params: { kind: string; tmdbId: string };
  /** The library's own id, which is another way to find a show's trailer. */
  Querystring: { itemId?: string; early?: string; wait?: string };
}

/** Shorter than any app waits for an answer. */
const WAIT_MS = 8_000;

/**
 * A title's trailer. When an administrator has turned that on, churn fetches
 * it and every app plays it from here. Otherwise, or when that fails, an app
 * can open YouTube with the id.
 */
export function registerTrailerRoutes(app: FastifyInstance, config: AppConfig, { connections, tmdbKey, files }: {
  connections: ConnectionStore;
  tmdbKey: TmdbKeyStore;
  files: TrailerFiles;
}): void {
  app.get<Title>("/api/trailers/:kind/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const id = await find(request);
    return id ? respond(id, connections.trailers() ? await files.state(id) : "off") : NONE;
  });

  /**
   * Answers at once, or with `wait` as soon as the trailer is ready, so nobody
   * has to keep asking. `early` is for a page that is open, before anyone has
   * asked to watch: churn may leave it at `available`.
   */
  app.post<Title>("/api/trailers/:kind/:tmdbId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const id = await find(request);
    if (!id) return NONE;
    if (!connections.trailers()) return respond(id, "off");
    const { early, wait } = request.query;
    const file = early === "1" ? await files.startEarly(id) : await files.start(id);
    return respond(id, file === "fetching" && wait === "1" ? await files.settled(id, WAIT_MS) : file);
  });

  app.get<{ Params: { id: string } }>("/api/trailers/file/:id", async (request, reply) => {
    requireAuth(request);
    const found = connections.trailers() ? await files.file(request.params.id) : null;
    if (!found) throw new ApiError(404, "trailer_not_found", "That trailer isn't here");
    reply.header("accept-ranges", "bytes").header("cache-control", "private, max-age=3600").type("video/mp4");
    const range = parseRange(request.headers.range, found.size);
    if (range === "outside") return reply.code(416).header("content-range", `bytes */${found.size}`).send();
    if (!range) return reply.header("content-length", found.size).send(createReadStream(found.path));
    return reply.code(206)
      .header("content-range", `bytes ${range.start}-${range.end}/${found.size}`)
      .header("content-length", range.end - range.start + 1)
      .send(createReadStream(found.path, range));
  });

  async function find(request: FastifyRequest<Title>): Promise<string | undefined> {
    const auth = requireAuth(request);
    const { kind } = request.params;
    const tmdbId = Number(request.params.tmdbId);
    if (kind !== "movie" && kind !== "show") throw new ApiError(404, "not_found", "Trailers are for a movie or a show");
    if (!Number.isSafeInteger(tmdbId) || tmdbId < 0) throw new ApiError(400, "invalid_id", "That is not a TMDB id");
    const known = tmdbId && kind === "movie" ? await metadataTrailer(tmdbId, config.requestTimeoutMs * 2) : undefined;
    if (known && YOUTUBE_ID.test(known)) return known;
    const key = tmdbKey.get()?.apiKey;
    const listed = tmdbId && key ? await tmdbTrailer(key, kind, tmdbId, config.requestTimeoutMs * 2).catch(() => undefined) : undefined;
    if (listed && YOUTUBE_ID.test(listed)) return listed;
    const { itemId } = request.query;
    if (typeof itemId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(itemId)) return undefined;
    const client = createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs, auth.accessToken, { deviceId: auth.deviceId });
    const item = await client.getItem(itemId, auth.user.id, ["RemoteTrailers"]).catch(() => undefined);
    return item?.RemoteTrailers?.map((trailer) => youtubeId(trailer.Url)).find((id) => id !== undefined);
  }
}

const NONE: TrailerResponse = { state: "none" };

function respond(id: string, file: "off" | "none" | "fetching" | "ready" | "failed"): TrailerResponse {
  return {
    state: "ok",
    youtubeId: id,
    file: file === "none" ? "available" : file,
    ...(file === "ready" ? { fileUrl: `/api/trailers/file/${id}` } : {}),
  };
}

/** One range, which is all players ask for. Anything else gets the whole file, as HTTP allows. */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | "outside" | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (start >= size) return "outside";
  return start > end ? undefined : { start, end };
}
