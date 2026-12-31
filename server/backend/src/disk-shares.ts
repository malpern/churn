import { setTimeout } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { movieMetadata, seriesMetadata } from "./activity.js";
import type { AuthUser, ProfileRecord } from "./auth.js";
import type { AppConfig } from "./config.js";
import {
  loadWatchData,
  rankDeleteSuggestions,
  type OwnedTitle,
} from "./delete-suggestions.js";
import {
  observeDownloads,
  ownerTagMatches,
  parseMediaDownloadTag,
  type GrabQuota,
} from "./direct-grab.js";
import { mapUntil } from "./concurrency.js";
import { libraryFileIds, settleImports, settleJoined, type ImportHistory } from "./direct-import.js";
import { downloadHolds, hasHolds } from "./download-holds.js";
import { ApiError } from "./errors.js";
import type { MediaAttributionStore } from "./media-attribution.js";
import { isActiveTorrent } from "./qbittorrent-activity.js";
import { aggregateDiskUsage, loadDiskSource } from "./stats.js";
import type {
  DeleteSuggestionsResponse,
  DiskShareAdminResponse,
  DiskShareSummary,
} from "./types.js";
import { createQbittorrentClient } from "./upstream/qbittorrent.js";
import { createArrClient } from "./upstream/servarr.js";

export const DISK_SHARES_VERSION = 1;
export const DISK_SHARES_FILENAME = "disk-shares.json";
/** A person is "near" their limit when at least 90% is used. */
export const NEAR_LIMIT_USED_PERCENT = 90;
/** How long to wait before asking the arr to scan the same download again. */
const SCAN_RETRY_MS = 5 * 60_000;
const MAX_DELETE_SUGGESTIONS = 12;

export interface DiskShareSettings {
  enabled: boolean;
  /** Jellyfin user id -> limit in bytes. Absent = equal share. */
  overrides: Record<string, number>;
}

/**
 * Override wins; otherwise totalBytes is split evenly across every profile.
 * `undefined` means "no limit" (feature disabled, admin, no capacity, no profiles).
 */
export function diskShareLimit(
  settings: DiskShareSettings,
  jellyfinUserId: string,
  totalBytes: number | undefined,
  userCount: number,
): number | undefined {
  if (!settings.enabled) {
    return undefined;
  }
  const override = settings.overrides[jellyfinUserId];
  if (override !== undefined) {
    return override;
  }
  if (totalBytes === undefined || totalBytes <= 0 || userCount <= 0) {
    return undefined;
  }
  return Math.floor(totalBytes / userCount);
}

export interface DiskShareService extends GrabQuota {
  setEnabled(enabled: boolean): Promise<void>;
  setUserLimit(jellyfinUserId: string, limitBytes: number | null): Promise<void>;
  removeOverride(jellyfinUserId: string): Promise<void>;
  summary(actor: AuthUser): Promise<DiskShareSummary>;
  adminSummary(): Promise<DiskShareAdminResponse>;
  /** Titles `actor` could delete to make room, stalest first. */
  suggestions(
    actor: AuthUser,
    exclude?: DeleteSuggestionTarget,
  ): Promise<DeleteSuggestionsResponse>;
}

/** The title being downloaded, which must not be offered for deletion. */
export interface DeleteSuggestionTarget {
  service: "sonarr" | "radarr";
  arrId: number;
}

export interface DiskShareServiceOptions {
  config: AppConfig;
  attribution: MediaAttributionStore;
  profiles: () => ProfileRecord[];
  /** Replaces every call the usage snapshot makes to the other services. */
  sources?: Partial<UsageSources>;
  onWarning: (message: string) => void;
}

export interface UsageSources {
  disk: () => ReturnType<typeof loadDiskSource>;
  series: ReturnType<typeof createArrClient>["listSeries"];
  movies: ReturnType<typeof createArrClient>["listMovies"];
  torrents: ReturnType<typeof createQbittorrentClient>["getTorrents"];
  history: ImportHistory;
  files: ReturnType<typeof createQbittorrentClient>["getTorrentFiles"];
  fileIds: (target: Parameters<typeof libraryFileIds>[1]) => ReturnType<typeof libraryFileIds>;
  now: () => number;
  /** Resolves after `ms`, unless it is stopped. */
  wait: (ms: number, signal: AbortSignal) => Promise<unknown>;
  /** Asks Sonarr or Radarr to scan the folder of a finished download. */
  scan: (service: "sonarr" | "radarr", command: Record<string, unknown> & { name: string }) => Promise<unknown>;
}

/** Owners with an import whose file may be in the library although its history
 * does not say so yet: the file changed, or could not be read before `timeUp`. */
async function possiblyLanded(
  imports: ReturnType<ReturnType<typeof downloadHolds>["imports"]>,
  fileIds: UsageSources["fileIds"],
  timeUp: (signal: AbortSignal) => Promise<unknown>,
): Promise<Set<string>> {
  const pending = imports.map(([, { service, title, before = [], files }, owner]) => ({
    owner, service, title, before: new Map(before), key: `${service} ${title}`,
    ids: files.filter((file) => !file[4]).map(([id]) => id),
  })).filter(({ ids }) => ids.length > 0);
  const titles = [...Map.groupBy(pending, ({ key }) => key).values()].filter(([one]) => one!.title !== undefined);
  const found = await mapUntil(titles, 6, timeUp, (same) =>
    fileIds({ service: same[0]!.service, arrId: same[0]!.title!, episodeIds: [...new Set(same.flatMap((one) => one.ids))] }));
  const read = new Map(titles.map((same, index) => [same[0]!.key, found[index]]));
  return new Set(pending.filter(({ key, ids, before }) => {
    const now = read.get(key);
    return !now || ids.some((id) => now.get(id) !== undefined && now.get(id) !== before.get(id));
  }).map(({ owner }) => owner));
}

interface UserUsage {
  libraryBytes: number;
  downloadBytes: number;
  /** Titles on disk that count toward this person's limit. */
  titles: OwnedTitle[];
}

interface UsageSnapshot {
  /** False when held space is unknown, so no download may rely on this snapshot. */
  holdsReadable: boolean;
  /** Owners with an import that may have landed while its space is still held, so
   * their usage may be too high. That is safe to enforce, but not to show. */
  unsettled: Set<string>;
  usable: boolean;
  detail?: string;
  totalBytes?: number;
  byUser: Map<string, UserUsage>;
  /** `kind:arrId` of every title with a download still running. */
  downloading: Set<string>;
}

export function createDiskShareService(
  options: DiskShareServiceOptions,
): DiskShareService {
  const { config, attribution, profiles, onWarning, sources = {} } = options;
  const filePath = path.join(config.stateDir, DISK_SHARES_FILENAME);
  const settings = loadSettings(filePath, onWarning);
  const clock = sources.now ?? Date.now;
  const reserved = new Map<string, number>();
  const scanRequests = new Map<string, number>();
  const warned = new Set<string>();
  let writeChain: Promise<void> = Promise.resolve();

  function warnOnce(message: string): void {
    if (warned.has(message)) {
      return;
    }
    warned.add(message);
    onWarning(message);
  }

  function persist(): Promise<void> {
    const state = {
      version: DISK_SHARES_VERSION,
      enabled: settings.enabled,
      overrides: { ...settings.overrides },
    };
    const write = writeChain
      .catch(() => {
        // A failed write must not block every later write.
      })
      .then(() => writeJson(filePath, state));
    writeChain = write;
    return write.catch((error: unknown) => {
      onWarning(
        `Could not save disk share settings: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  async function loadSnapshot(): Promise<UsageSnapshot> {
    const qbittorrent = createQbittorrentClient(
      config.qbittorrent,
      config.requestTimeoutMs,
    );
    const sonarr = createArrClient(
      "sonarr",
      config.services.sonarr,
      config.requestTimeoutMs,
    );
    const radarr = createArrClient(
      "radarr",
      config.services.radarr,
      config.requestTimeoutMs,
    );
    const readLibrary = () => Promise.allSettled([
      (sources.disk ?? (() => loadDiskSource(config)))(),
      (sources.series ?? sonarr.listSeries)(),
      (sources.movies ?? radarr.listMovies)(),
      (sources.torrents ?? qbittorrent.getTorrents)(),
    ]);
    const history = sources.history ?? ((service, since) =>
      (service === "radarr" ? radarr : sonarr).getImportsSince(since));
    const fileIds = sources.fileIds ?? ((target) =>
      libraryFileIds((service) => service === "radarr" ? radarr : sonarr, target));
    const timeUp = (signal: AbortSignal) =>
      (sources.wait ?? ((ms) => setTimeout(ms, undefined, { signal })))(config.requestTimeoutMs, signal);
    const holds = downloadHolds(config.stateDir);
    const observe = (asked: number, check?: (generation: number) => void, doubled?: Set<string>) => observeDownloads(config.stateDir,
      library[3].status === "fulfilled" ? library[3].value : undefined, isActiveTorrent, clock(), asked, check, doubled);
    const generation = () => hasHolds(config.stateDir) ? holds.generation() : 0;
    let holdsReadable = true;
    let library: Awaited<ReturnType<typeof readLibrary>>;
    let unsettled: Set<string> | undefined;
    let held = new Map<string, number>();
    // An import that lands while the library is read could count twice or not at
    // all, so read again until no held space changed in between. Both arrs save
    // the file before they write its history and add sizes up from the saved
    // files on every request, so a library read after the history has the file.
    for (let attempt = 0; ; attempt++) {
      let before: number | undefined;
      try { before = generation(); } catch { /* It may be readable by the next attempt. */ }
      const asked = clock();
      library = await readLibrary();
      try {
        // A torrent that was added again must be known before the history is read: what
        // the last copy brought in would settle this one.
        observe(asked);
        const settlement = await settleImports(config.stateDir, history);
        const listed = library[3].status === "fulfilled" && Array.isArray(library[3].value) ? library[3].value : [];
        for (const owner of await settleJoined(config.stateDir, listed, asked, history, sources.files ?? qbittorrent.getTorrentFiles, timeUp)) settlement.add(owner);
        // Space held for a download that no other figure counts yet: not listed,
        // or finished and waiting for its import.
        held = observe(asked, now => { if (now !== before) throw new Error("Held space changed"); }, settlement);
        // A file is in the library just before its history says so, and until then
        // it counts twice. If the history never says so, nobody can tell until the
        // hold idles out. Read after the sizes, so an unchanged file is not in them.
        for (const owner of await possiblyLanded(hasHolds(config.stateDir) ? holds.imports() : [], fileIds, timeUp)) settlement.add(owner);
        unsettled = settlement;
        break;
      } catch {
        if (attempt < 2) continue;
      }
      try { held = observe(asked); } catch {
        holdsReadable = false;
        warnOnce("Could not read the space held for downloads");
      }
      break;
    }
    const [disk, series, movies, torrents] = library;

    const userProfiles = profiles();
    const byUser = new Map<string, UserUsage>();
    for (const profile of userProfiles) {
      byUser.set(profile.jellyfinUserId, {
        libraryBytes: 0,
        downloadBytes: 0,
        titles: [],
      });
    }

    /** Asks the arr to rescan the folder a finished grab landed in. */
    const requestScan = (
      media: { kind: "movie" | "series"; arrId: number },
      scanKey: string,
    ): void => {
      const last = scanRequests.get(scanKey);
      const now = clock();
      if (last !== undefined && now - last < SCAN_RETRY_MS) {
        return;
      }
      scanRequests.set(scanKey, now);
      const command =
        media.kind === "movie"
          ? { name: "RescanMovie", movieId: media.arrId }
          : { name: "RescanSeries", seriesId: media.arrId };
      const service = media.kind === "movie" ? "radarr" : "sonarr";
      const scan = sources.scan ?? ((_, body) => (service === "radarr" ? radarr : sonarr).runCommand(body));
      void scan(service, command).catch(() => {
        warnOnce("Could not ask Radarr or Sonarr to scan a finished download");
      });
    };

    let detail: string | undefined;
    if (series.status === "rejected" || movies.status === "rejected") {
      detail = "Could not read media sizes from Sonarr or Radarr";
    }
    if (disk.status === "rejected") {
      detail ??= "Could not read disk space from Sonarr or Radarr";
    }
    if (torrents.status === "rejected") {
      detail ??= "Could not read qBittorrent downloads";
    }

    const totalBytes =
      disk.status === "fulfilled"
        ? aggregateDiskUsage(disk.value.diskSpace, disk.value.rootFolders)?.totalBytes
        : undefined;

    if (series.status === "fulfilled") {
      for (const entry of series.value) {
        const addedBy = attribution.get({
          kind: "series",
          tvdbId: entry.tvdbId,
          tmdbId: entry.tmdbId,
        });
        const usage = addedBy ? byUser.get(addedBy.id) : undefined;
        if (usage) {
          const sizeBytes = bytesOf(entry.statistics?.sizeOnDisk);
          usage.libraryBytes += sizeBytes;
          addOwnedTitle(usage, "series", entry.id, seriesMetadata(entry), sizeBytes);
        }
      }
    }
    if (movies.status === "fulfilled") {
      for (const entry of movies.value) {
        const addedBy = attribution.get({ kind: "movie", tmdbId: entry.tmdbId });
        const usage = addedBy ? byUser.get(addedBy.id) : undefined;
        if (usage) {
          const sizeBytes = bytesOf(entry.statistics?.sizeOnDisk);
          usage.libraryBytes += sizeBytes;
          addOwnedTitle(usage, "movie", entry.id, movieMetadata(entry), sizeBytes);
        }
      }
    }
    const bytesOnDisk = new Map<string, number>();
    if (movies.status === "fulfilled") {
      for (const entry of movies.value) {
        bytesOnDisk.set(`movie:${entry.id}`, bytesOf(entry.statistics?.sizeOnDisk));
      }
    }
    if (series.status === "fulfilled") {
      for (const entry of series.value) {
        bytesOnDisk.set(`series:${entry.id}`, bytesOf(entry.statistics?.sizeOnDisk));
      }
    }

    const downloading = new Set<string>();
    if (torrents.status === "fulfilled") {
      for (const torrent of torrents.value) {
        if (isActiveTorrent(torrent)) {
          const active = parseMediaDownloadTag(torrent.tags);
          if (active) {
            downloading.add(`${active.kind}:${active.arrId}`);
          }
          for (const profile of userProfiles) {
            if (ownerTagMatches(torrent.tags, profile.jellyfinUserId)) {
              const usage = byUser.get(profile.jellyfinUserId);
              if (usage) {
                usage.downloadBytes += bytesOf(torrent.size);
              }
            }
          }
          continue;
        }
        // Direct grabs download into the finished library folder, so the arr
        // only learns about the file from a library scan. Until that scan
        // runs, its statistics report nothing and the share looks empty.
        const media = parseMediaDownloadTag(torrent.tags);
        if (!media) {
          continue;
        }
        const key = `${media.kind}:${media.arrId}`;
        const onDisk = bytesOnDisk.get(key);
        if (onDisk === undefined) {
          continue;
        }
        const scanKey = torrent.hash ?? torrent.infohash_v1 ?? torrent.name ?? key;
        if (onDisk > 0) {
          scanRequests.delete(scanKey);
          continue;
        }
        requestScan(media, scanKey);
      }
    }

    if (!holdsReadable) detail ??= "Could not read the space held for downloads";
    for (const [owner, bytes] of held) {
      const usage = byUser.get(owner) ?? { libraryBytes: 0, downloadBytes: 0, titles: [] };
      usage.downloadBytes += bytes;
      byUser.set(owner, usage);
    }

    return {
      usable: detail === undefined,
      unsettled: unsettled ?? new Set(byUser.keys()),
      holdsReadable,
      ...(detail !== undefined ? { detail } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
      byUser,
      downloading,
    };
  }

  const holds = downloadHolds(config.stateDir);
  const busy = () => new ApiError(409, "disk_share_busy", "Downloads changed during the space check. Try again.");
  /** An unreadable database must not let a download through, nor look like a crash. */
  function held<T>(use: () => T): T {
    try {
      return use();
    } catch (error) {
      throw error instanceof ApiError ? error : busy();
    }
  }

  async function reserve(actor: AuthUser, bytes: number, ticket?: string): Promise<boolean> {
    if (actor.isAdmin || !settings.enabled || bytes <= 0) {
      return false;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      // Unchanged holds make the held bytes in this snapshot exact.
      const revision = held(() => holds.revision(actor.id));
      const snapshot = await loadSnapshot();
      if (!snapshot.holdsReadable) throw busy();
      if (!snapshot.usable) {
        warnOnce(
          `Disk share check skipped (${snapshot.detail ?? "usage is unavailable"}); allowing the download`,
        );
        return false;
      }
      const limit = diskShareLimit(
        settings,
        actor.id,
        snapshot.totalBytes,
        profiles().length,
      );
      if (limit === undefined) {
        return false;
      }
      const usage = snapshot.byUser.get(actor.id);
      const accepted = held(() => holds.reserve(actor.id, ticket, bytes, revision, () => {
        const used =
          (usage?.libraryBytes ?? 0) +
          (usage?.downloadBytes ?? 0) +
          (reserved.get(actor.id) ?? 0);
        if (used + bytes > limit) {
          if (snapshot.unsettled.has(actor.id)) throw busy();
          throw new ApiError(
            409,
            "disk_share_exceeded",
            `This download is ${formatGigabytes(bytes)}, but your ${formatGigabytes(limit)} share only has ${formatGigabytes(Math.max(0, limit - used))} free. Remove something you have finished with, then try again.`,
          );
        }
      }));
      if (!accepted) continue;
      if (ticket === undefined) reserved.set(actor.id, (reserved.get(actor.id) ?? 0) + bytes);
      return true;
    }
    throw busy();
  }

  function release(actorId: string, bytes: number, ticket?: string): void {
    if (ticket !== undefined) {
      // A failure here must not replace the outcome of the grab itself.
      try { holds.drop(actorId, ticket); }
      catch { warnOnce("Could not return reserved download space yet"); }
      return;
    }
    const current = reserved.get(actorId);
    if (current === undefined) {
      return;
    }
    const next = Math.max(0, current - bytes);
    if (next === 0) {
      reserved.delete(actorId);
    } else {
      reserved.set(actorId, next);
    }
  }

  /** A snapshot to show: exact for this person, or for everyone when nobody is
   * given, and otherwise marked as unavailable. */
  async function loadUsage(owner?: string): Promise<UsageSnapshot> {
    const snapshot = await loadSnapshot();
    return !(owner === undefined ? snapshot.unsettled.size : snapshot.unsettled.has(owner)) ? snapshot
      : { ...snapshot, usable: false, detail: snapshot.detail ?? "Could not check which downloads were imported" };
  }

  async function summary(actor: AuthUser): Promise<DiskShareSummary> {
    const userCount = profiles().length;
    if (!settings.enabled) {
      return {
        enabled: false,
        state: "ok",
        userCount,
        limitBytes: null,
        usedBytes: 0,
        libraryBytes: 0,
        downloadBytes: 0,
        remainingBytes: null,
        usedPercent: null,
        nearLimit: false,
        customLimit: false,
      };
    }

    // Admins are never limited, so skip the upstream snapshot entirely.
    if (actor.isAdmin) {
      return {
        enabled: true,
        state: "ok",
        userCount,
        limitBytes: null,
        usedBytes: 0,
        libraryBytes: 0,
        downloadBytes: 0,
        remainingBytes: null,
        usedPercent: null,
        nearLimit: false,
        customLimit: false,
      };
    }

    const snapshot = await loadUsage(actor.id);
    const limit = diskShareLimit(settings, actor.id, snapshot.totalBytes, userCount);
    const usage = snapshot.byUser.get(actor.id);
    const libraryBytes = usage?.libraryBytes ?? 0;
    const downloadBytes = usage?.downloadBytes ?? 0;
    const usedBytes = libraryBytes + downloadBytes;
    return {
      enabled: true,
      state: snapshot.usable ? "ok" : "unavailable",
      ...(snapshot.detail !== undefined ? { detail: snapshot.detail } : {}),
      userCount,
      limitBytes: limit ?? null,
      usedBytes,
      libraryBytes,
      downloadBytes,
      remainingBytes: limit === undefined ? null : Math.max(0, limit - usedBytes),
      usedPercent:
        limit === undefined
          ? null
          : Math.round((usedBytes / limit) * 1000) / 10,
      nearLimit:
        snapshot.usable &&
        limit !== undefined &&
        limit > 0 &&
        usedBytes >= (limit * NEAR_LIMIT_USED_PERCENT) / 100,
      customLimit: settings.overrides[actor.id] !== undefined,
    };
  }

  async function adminSummary(): Promise<DiskShareAdminResponse> {
    const userProfiles = profiles();
    const userCount = userProfiles.length;
    if (!settings.enabled) {
      return {
        enabled: false,
        state: "ok",
        userCount,
        users: userProfiles.map((profile) => ({
          profileId: profile.id,
          jellyfinUserId: profile.jellyfinUserId,
          name: profile.name,
          limitBytes: null,
          customLimit: false,
          usedBytes: 0,
          nearLimit: false,
        })),
      };
    }

    const snapshot = await loadUsage();
    const equalShareBytes =
      snapshot.totalBytes !== undefined && userCount > 0
        ? Math.floor(snapshot.totalBytes / userCount)
        : undefined;
    return {
      enabled: true,
      state: snapshot.usable ? "ok" : "unavailable",
      ...(snapshot.detail !== undefined ? { detail: snapshot.detail } : {}),
      ...(snapshot.totalBytes !== undefined
        ? { totalBytes: snapshot.totalBytes }
        : {}),
      ...(equalShareBytes !== undefined ? { equalShareBytes } : {}),
      userCount,
      users: userProfiles.map((profile) => {
        const limit = diskShareLimit(
          settings,
          profile.jellyfinUserId,
          snapshot.totalBytes,
          userCount,
        );
        const usage = snapshot.byUser.get(profile.jellyfinUserId);
        const usedBytes = (usage?.libraryBytes ?? 0) + (usage?.downloadBytes ?? 0);
        return {
          profileId: profile.id,
          jellyfinUserId: profile.jellyfinUserId,
          name: profile.name,
          limitBytes: limit ?? null,
          customLimit: settings.overrides[profile.jellyfinUserId] !== undefined,
          usedBytes,
          nearLimit:
            snapshot.usable &&
            limit !== undefined &&
            limit > 0 &&
            usedBytes >= (limit * NEAR_LIMIT_USED_PERCENT) / 100,
        };
      }),
    };
  }

  async function suggestions(
    actor: AuthUser,
    exclude?: DeleteSuggestionTarget,
  ): Promise<DeleteSuggestionsResponse> {
    // Nothing to make room for: admins and a disabled feature have no limit.
    if (!settings.enabled || actor.isAdmin) {
      return { state: "ok", items: [] };
    }
    const snapshot = await loadUsage(actor.id);
    if (!snapshot.usable) {
      return {
        state: "unavailable",
        ...(snapshot.detail !== undefined ? { detail: snapshot.detail } : {}),
        items: [],
      };
    }
    const titles = (snapshot.byUser.get(actor.id)?.titles ?? []).filter(
      (title) =>
        !snapshot.downloading.has(`${title.kind}:${title.arrId}`) &&
        !(title.service === exclude?.service && title.arrId === exclude.arrId),
    );
    if (titles.length === 0) {
      return { state: "ok", items: [] };
    }
    try {
      const { catalog, watched } = await loadWatchData(config);
      return {
        state: "ok",
        items: rankDeleteSuggestions(titles, catalog, watched).slice(
          0,
          MAX_DELETE_SUGGESTIONS,
        ),
      };
    } catch {
      // Ranking on part of the household's history could put something another
      // person is watching at the top, so offer nothing instead.
      return {
        state: "unavailable",
        detail: "Could not read watch history from Jellyfin",
        items: [],
      };
    }
  }

  return {
    setEnabled: async (enabled) => {
      settings.enabled = enabled;
      await persist();
    },
    setUserLimit: async (jellyfinUserId, limitBytes) => {
      if (limitBytes === null) {
        delete settings.overrides[jellyfinUserId];
      } else {
        settings.overrides[jellyfinUserId] = limitBytes;
      }
      await persist();
    },
    removeOverride: async (jellyfinUserId) => {
      if (settings.overrides[jellyfinUserId] === undefined) {
        return;
      }
      delete settings.overrides[jellyfinUserId];
      await persist();
    },
    summary,
    adminSummary,
    suggestions,
    reserve,
    release,
  };
}

function addOwnedTitle(
  usage: UserUsage,
  kind: "movie" | "series",
  arrId: number | undefined,
  metadata: ReturnType<typeof movieMetadata>,
  sizeBytes: number,
): void {
  const title = metadata.title?.trim();
  if (arrId === undefined || !title || sizeBytes <= 0) {
    return;
  }
  usage.titles.push({
    service: kind === "movie" ? "radarr" : "sonarr",
    kind,
    arrId,
    title,
    sizeBytes,
    ...(metadata.year !== undefined ? { year: metadata.year } : {}),
    ...(metadata.imageUrl !== undefined ? { imageUrl: metadata.imageUrl } : {}),
    ...(metadata.tmdbId !== undefined ? { tmdbId: metadata.tmdbId } : {}),
    ...(metadata.tvdbId !== undefined ? { tvdbId: metadata.tvdbId } : {}),
  });
}

/** One decimal everywhere; no magnitude branch. */
function formatGigabytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function bytesOf(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function defaultSettings(): DiskShareSettings {
  return { enabled: false, overrides: {} };
}

function loadSettings(
  filePath: string,
  onWarning: (message: string) => void,
): DiskShareSettings {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    if (!isMissingFile(error)) {
      onWarning(`Ignoring unreadable disk share file at ${filePath}`);
    }
    return defaultSettings();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    onWarning(`Ignoring corrupt disk share file at ${filePath}`);
    return defaultSettings();
  }

  if (
    !isRecord(parsed) ||
    parsed.version !== DISK_SHARES_VERSION ||
    typeof parsed.enabled !== "boolean"
  ) {
    onWarning(`Ignoring unsupported disk share file at ${filePath}`);
    return defaultSettings();
  }

  const overrides: Record<string, number> = {};
  if (isRecord(parsed.overrides)) {
    for (const [id, value] of Object.entries(parsed.overrides)) {
      if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
        overrides[id] = value;
      }
    }
  }
  return { enabled: parsed.enabled, overrides };
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value), {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, filePath);
}
