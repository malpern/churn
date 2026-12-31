import { withImportStatus } from "./direct-grab.js";
import type { AppConfig } from "./config.js";
import { parseMediaDownloadTag } from "./direct-grab.js";
import {
  buildQbittorrentActivity,
  isActiveTorrent,
  movieTorrentActivity,
  type ActivityCatalog,
} from "./qbittorrent-activity.js";
import type { ActivityResponse, ActivityServiceState } from "./types.js";
import { errorMessage, stateForError } from "./upstream/states.js";
import {
  createArrClient,
  type ServarrMovieResource,
  type ServarrSeriesResource,
} from "./upstream/servarr.js";
import { createQbittorrentClient, type QbittorrentTorrent } from "./upstream/qbittorrent.js";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export interface ActivityFeedOptions {
  now?: () => number;
  /** How long a whole activity snapshot is reused before re-reading qBittorrent. */
  snapshotTtlMs?: number;
  /** How long the Sonarr/Radarr catalog used for title matching is reused. */
  metadataTtlMs?: number;
  /**
   * The shortest gap between early catalog reloads. A download tagged with a
   * movie or series the cached catalog lacks (one added seconds ago) reloads
   * it before the TTL runs out, but no more often than this, so a tag that
   * names something deleted does not reload it on every poll.
   */
  catalogRefreshMs?: number;
}

export interface ActivityFeed {
  get(): Promise<ActivityResponse>;
}

/**
 * The UI polls this frequently, so requests need to be cheap. A snapshot cache
 * coalesces every browser tab into one qBittorrent refresh, and the catalog
 * cache keeps the per-title library lookups out of the hot path.
 */
const DEFAULT_SNAPSHOT_TTL_MS = 400;
const DEFAULT_METADATA_TTL_MS = 5 * 60_000;
const DEFAULT_CATALOG_REFRESH_MS = 15_000;

export function createActivityFeed(
  config: AppConfig,
  options: ActivityFeedOptions = {},
): ActivityFeed {
  const now = options.now ?? Date.now;
  const snapshotTtlMs = options.snapshotTtlMs ?? DEFAULT_SNAPSHOT_TTL_MS;
  const catalogTtlMs = options.metadataTtlMs ?? DEFAULT_METADATA_TTL_MS;
  const catalogRefreshMs = options.catalogRefreshMs ?? DEFAULT_CATALOG_REFRESH_MS;
  let lastEarlyRefresh = Number.NEGATIVE_INFINITY;

  let snapshot: CacheEntry<ActivityResponse> | undefined;
  let inFlight: Promise<ActivityResponse> | undefined;
  let seriesCache: CacheEntry<ServarrSeriesResource[]> | undefined;
  let movieCache: CacheEntry<ServarrMovieResource[]> | undefined;
  async function loadCatalog(): Promise<ActivityCatalog> {
    const [series, movies] = await Promise.all([
      loadCachedSeries(config, now, catalogTtlMs, () => seriesCache, (entry) => {
        seriesCache = entry;
      }),
      loadCachedMovies(config, now, catalogTtlMs, () => movieCache, (entry) => {
        movieCache = entry;
      }),
    ]);
    return { series, movies };
  }

  async function load(): Promise<ActivityResponse> {
    const [loaded, qbittorrent] = await Promise.all([
      loadCatalog(),
      loadQbittorrent(config),
    ]);
    let catalog = loaded;
    // A download Churn started for a title added moments ago names it in its
    // tag, but the cached catalog may predate it. Reload rather than show the
    // download without its title for the rest of the TTL.
    const missing = missingTaggedKinds(qbittorrent.torrents, catalog);
    if (missing.size > 0 && now() - lastEarlyRefresh >= catalogRefreshMs) {
      lastEarlyRefresh = now();
      if (missing.has("series")) {
        seriesCache = undefined;
      }
      if (missing.has("movie")) {
        movieCache = undefined;
      }
      catalog = await loadCatalog();
    }
    const items = buildQbittorrentActivity(qbittorrent.torrents, catalog);

    // A finished torrent whose Radarr movie still has no file is mid-import.
    // Leaving it out makes the library fall back to "Pick a version" even
    // though a release is already downloaded and being imported.
    for (const movie of catalog.movies) {
      if (movie.hasFile) {
        continue;
      }
      const importing = movieTorrentActivity(qbittorrent.torrents, movie, {
        now,
        indexed: false,
      });
      if (importing?.status === "importing") {
        items.push(importing);
      }
    }

    return {
      checkedAt: new Date(now()).toISOString(),
      services: [qbittorrent.status],
      items,
      total: items.length,
    };
  }

  return {
    get(): Promise<ActivityResponse> {
      if (snapshot && now() < snapshot.expiresAt) {
        return Promise.resolve(snapshot.value);
      }
      if (inFlight) {
        return inFlight;
      }
      inFlight = load()
        .then((response) => {
          snapshot = { value: response, expiresAt: now() + snapshotTtlMs };
          return response;
        })
        .finally(() => {
          inFlight = undefined;
        });
      return inFlight;
    },
  };
}

/** The kinds whose catalog lacks a title some active download is tagged with. */
function missingTaggedKinds(
  torrents: Parameters<typeof buildQbittorrentActivity>[0],
  catalog: ActivityCatalog,
): Set<"movie" | "series"> {
  const missing = new Set<"movie" | "series">();
  for (const torrent of torrents) {
    // Finished movie torrents also need a title until Radarr imports them.
    const link = parseMediaDownloadTag(torrent.tags);
    if (!link || (link.kind !== "movie" && !isActiveTorrent(torrent))) {
      continue;
    }
    const known =
      link.kind === "movie"
        ? catalog.movies.some((movie) => movie.id === link.arrId)
        : catalog.series.some((series) => series.id === link.arrId);
    if (!known) {
      missing.add(link.kind);
    }
  }
  return missing;
}

async function loadCachedSeries(
  config: AppConfig,
  now: () => number,
  ttlMs: number,
  getCache: () => CacheEntry<ServarrSeriesResource[]> | undefined,
  setCache: (entry: CacheEntry<ServarrSeriesResource[]>) => void,
): Promise<ServarrSeriesResource[]> {
  const cached = getCache();
  if (cached && now() < cached.expiresAt) {
    return cached.value;
  }
  const service = config.services.sonarr;
  if (!service.apiKey) {
    return [];
  }
  try {
    const client = createArrClient("sonarr", service, config.requestTimeoutMs);
    const value = await client.listSeries();
    setCache({ value, expiresAt: now() + ttlMs });
    return value;
  } catch {
    return [];
  }
}

async function loadCachedMovies(
  config: AppConfig,
  now: () => number,
  ttlMs: number,
  getCache: () => CacheEntry<ServarrMovieResource[]> | undefined,
  setCache: (entry: CacheEntry<ServarrMovieResource[]>) => void,
): Promise<ServarrMovieResource[]> {
  const cached = getCache();
  if (cached && now() < cached.expiresAt) {
    return cached.value;
  }
  const service = config.services.radarr;
  if (!service.apiKey) {
    return [];
  }
  try {
    const client = createArrClient("radarr", service, config.requestTimeoutMs);
    const value = await client.listMovies();
    setCache({ value, expiresAt: now() + ttlMs });
    return value;
  } catch {
    return [];
  }
}

async function loadQbittorrent(config: AppConfig): Promise<{
  torrents: Awaited<ReturnType<ReturnType<typeof createQbittorrentClient>["getTorrents"]>>;
  status: ActivityServiceState;
}> {
  if (!config.qbittorrent.apiKey) {
    return {
      torrents: [],
      status: {
        id: "qbittorrent",
        state: "unconfigured",
        detail: "Set QBITTORRENT_API_KEY or keep the seeded qBittorrent config file",
        count: 0,
      },
    };
  }
  try {
    const client = createQbittorrentClient(
      config.qbittorrent,
      Math.min(config.requestTimeoutMs, 2_000),
    );
    const torrents = withImportStatus(await client.getTorrents(), config.stateDir);
    return {
      torrents,
      status: {
        id: "qbittorrent",
        state: "ok",
        count: torrents.filter(isActiveTorrent).length,
      },
    };
  } catch (error) {
    return {
      torrents: [],
      status: {
        id: "qbittorrent",
        state: stateForError(error),
        detail: errorMessage(error),
        count: 0,
      },
    };
  }
}
