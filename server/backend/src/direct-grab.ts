import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type { AuthUser } from "./auth.js";
import type { AppConfig } from "./config.js";
import { downloadHolds, hasHolds } from "./download-holds.js";
import { isCompletedTorrent } from "./download-import.js";
import { ApiError, UpstreamError } from "./errors.js";
import { splitTags } from "./transfer-identity.js";
import {
  createQbittorrentClient,
  normalizeInfoHash,
  type QbittorrentTorrent,
} from "./upstream/qbittorrent.js";
import { errorMessage } from "./upstream/states.js";

/** Applied to every download churn sends straight to qBittorrent. */
export const DIRECT_DOWNLOAD_TAG = "churn-direct";

/**
 * Direct downloads save into qBittorrent's download folder, like Sonarr and
 * Radarr grabs, and seed from there; churn has the arr import a copy into the
 * library (direct-import.ts). The tags record where each torrent is, so a
 * restart picks up where it left off without a state file:
 * - `churn-import`: saved outside the library; churn imports it once finished.
 *   Direct downloads without it predate this and were saved into the library.
 * - `churn-imported`: the arr accepted the import. Set before the import is
 *   sent, so a crash in between can never import the same files twice.
 * - `churn-import-failed`: every attempt failed. Remove it in qBittorrent to
 *   try again.
 */
export const DIRECT_IMPORT_TAG = "churn-import";
/** Added, but not yet confirmed to be what was asked for. */
export const DIRECT_PENDING_TAG = "churn-unverified";
export const DIRECT_IMPORTED_TAG = "churn-imported";
export const DIRECT_IMPORT_FAILED_TAG = "churn-import-failed";

const OWNER_TAG_PREFIX = "churn-user-";
export const OWNER_TAG_PATTERN = /^churn-user-([0-9a-f]{16})$/;

export const MEDIA_TAG_PATTERN = /^churn-(movie|series)-(\d+)$/;
export const COVERAGE_TAG_PATTERN = /^churn-covers-s(\d+(?:\+\d+)*)(?:-e(\d+(?:\+\d+)*))?$/;

/** qBittorrent's download folder as the installer sets it up (qbittorrent-init.sh). */
export const DEFAULT_DOWNLOAD_ROOT = "/data";

/**
 * qBittorrent categories for direct downloads. They must differ from the
 * categories Sonarr and Radarr watch ("tv" and "movies"). Otherwise the arr's
 * completed-download handling would import the finished torrent on its own,
 * guessing the title from the release name, alongside churn's own import.
 */
export const DIRECT_TV_CATEGORY = "churn-tv";
export const DIRECT_MOVIE_CATEGORY = "churn-movies";

/** Category a direct download of this kind is filed under. */
export function directDownloadCategory(kind: "movie" | "series"): string {
  return kind === "movie" ? DIRECT_MOVIE_CATEGORY : DIRECT_TV_CATEGORY;
}

/** Arr categories older churn versions filed direct downloads under. */
export const LEGACY_DIRECT_CATEGORIES: Record<string, string> = {
  tv: DIRECT_TV_CATEGORY,
  movies: DIRECT_MOVIE_CATEGORY,
};

/** Extensions that can execute code or install software on a media client. */
const EXECUTABLE_EXTENSIONS: Record<string, true> = {
  // Windows executables, installers, scripts, and shortcuts
  exe: true, com: true, msi: true, msix: true, msp: true, mst: true, scr: true,
  pif: true, cpl: true, dll: true, ocx: true, sys: true, bat: true, cmd: true,
  ps1: true, psm1: true, vbs: true, vbe: true, js: true, jse: true, mjs: true,
  cjs: true, wsf: true, wsh: true, hta: true, lnk: true, url: true, reg: true,
  inf: true, scf: true, jar: true, class: true,
  // macOS/Linux executables and scripts
  app: true, command: true, dmg: true, pkg: true, deb: true, rpm: true, apk: true,
  appimage: true, run: true, bin: true, elf: true, so: true, dylib: true, sh: true,
  bash: true, zsh: true, fish: true, csh: true, ksh: true,
  // Interpreter scripts
  py: true, pyc: true, pl: true, rb: true, php: true,
};

/**
 * True when a torrent file can execute or install something. Checked against
 * the basename so directory names cannot hide or trigger a match.
 */
export function isExecutableFilename(fileName: string): boolean {
  const normalized = fileName.replace(/\\/g, "/");
  const base = path.posix.basename(normalized).trim().toLowerCase().replace(/[. ]+$/g, "");
  const dot = base.lastIndexOf(".");
  if (dot < 0) {
    return false;
  }
  return EXECUTABLE_EXTENSIONS[base.slice(dot + 1)] === true;
}

/** Stable per-user tag; short enough for qBittorrent's tag field. */
export function mediaOwnerTag(userId: string): string {
  return `${OWNER_TAG_PREFIX}${createHash("sha256").update(userId).digest("hex").slice(0, 16)}`;
}

/** True when `tags` already names an owner (any owner, not just `userId`). */
export function hasOwnerTag(tags: string | undefined): boolean {
  return splitTags(tags).some((tag) => OWNER_TAG_PATTERN.test(tag));
}

/** True when the torrent is owned by `userId`. */
export function ownerTagMatches(tags: string | undefined, userId: string): boolean {
  const wanted = mediaOwnerTag(userId);
  return splitTags(tags).includes(wanted);
}

/** Implemented by the disk-share service; throws ApiError when over the limit. */
export interface GrabQuota {
  /** False when no limit applies, so nothing was held. */
  reserve(actor: AuthUser, bytes: number, ticket?: string): Promise<boolean>;
  release(actorId: string, bytes: number, ticket?: string): void;
}

/** Names one submission, so its held space can be matched to its torrent. */
const REQUEST_TAG_PREFIX = "churn-request-";

/** The request tags on a torrent. qBittorrent merges those of duplicate requests. */
export function requestTickets(torrent: QbittorrentTorrent): string[] {
  return splitTags(torrent.tags).filter(tag => tag.startsWith(REQUEST_TAG_PREFIX));
}

/** When this copy of a torrent was added, in milliseconds. An odd time is no time. */
export const addedAt = ({ added_on: added }: QbittorrentTorrent): number | undefined =>
  added && added > 0 && added < 1e11 ? added * 1000 : undefined;

/**
 * Match held space against one complete queue listing, or against none when it
 * could not be read. Returns the held bytes per owner id that the listing does
 * not already count as an active download.
 */
export function observeDownloads(
  dir: string,
  rows: QbittorrentTorrent[] | undefined,
  active: (row: QbittorrentTorrent) => boolean,
  now: number,
  asked = now,
  check?: (generation: number) => void,
  doubled?: Set<string>,
): Map<string, number> {
  if (!hasHolds(dir)) return new Map();
  // Indexed before the transaction, which other downloads wait for.
  const byTicket = new Map<string, QbittorrentTorrent[]>();
  // A row without tags is not a held download. One odd row must not keep others
  // from ever counting as missing.
  const listed = Array.isArray(rows);
  for (const row of listed ? rows : []) {
    if (typeof row?.tags !== "string") continue;
    for (const ticket of requestTickets(row)) byTicket.set(ticket, [...(byTicket.get(ticket) ?? []), row]);
  }
  return downloadHolds(dir).observe((ticket, owner) => {
    const own = byTicket.get(ticket);
    if (!own) return listed ? "idle" : "unknown";
    const idOf = (row: QbittorrentTorrent) => [row.hash, row.infohash_v1, row.infohash_v2].find(id =>
      typeof id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(id) && !/^0+$/.test(id));
    const known = own.filter(row => ownerTagMatches(row.tags, owner) && idOf(row));
    const torrent = known[0] && { torrent: idOf(known[0])!.toLowerCase(),
      ...(addedAt(known[0]) ? { added: addedAt(known[0]) } : {}) };
    const sized = known.filter(row => typeof row.size === "number" && Number.isFinite(row.size) && row.size > 0);
    const counted = sized.find(active);
    if (counted) return { ...torrent, state: "counted", size: counted.size! };
    // Somebody else's torrent is charged to them, so this request only waits out its time.
    const others = (row: QbittorrentTorrent) => hasOwnerTag(row.tags) && !ownerTagMatches(row.tags, owner);
    // An import that is still to come needs the space, however long Sonarr or Radarr is away.
    const pending = (row: QbittorrentTorrent) => isCompletedTorrent(row) && splitTags(row.tags).includes(DIRECT_IMPORT_TAG) &&
      ![DIRECT_IMPORTED_TAG, DIRECT_IMPORT_FAILED_TAG].some(tag => splitTags(row.tags).includes(tag));
    return { ...torrent, state: own.some(row => !others(row) && (active(row) || pending(row))) ? "waiting" : "idle", ...(sized[0] ? { size: sized[0].size! } : {}) };
  }, now, asked, check, doubled);
}

/** Return the space held for a download that qBittorrent confirmed it removed, or
 * that the library has in full: then `landed` says when that was found. */
export function returnSpace(dir: string, torrent: QbittorrentTorrent, landed?: number): void {
  const tickets = requestTickets(torrent);
  if (!tickets.length || !hasHolds(dir)) return;
  try {
    const holds = downloadHolds(dir);
    if (landed === undefined) holds.release(tickets);
    else holds.finished(tickets, landed);
  } catch {
    // The removal or import itself succeeded. An idle download's space returns within a day.
  }
}

/** Removes each torrent once. Returns how many qBittorrent confirmed. */
export async function removeTorrents(
  dir: string,
  client: Pick<ReturnType<typeof createQbittorrentClient>, "removeTorrent">,
  torrents: QbittorrentTorrent[],
  deleteFiles: boolean,
): Promise<number> {
  const byHash = new Map<string, QbittorrentTorrent>();
  for (const torrent of torrents) {
    const hash = torrent.hash ?? torrent.infohash_v1 ?? torrent.infohash_v2;
    if (hash?.trim()) byHash.set(hash, torrent);
  }
  const removed = await Promise.all([...byHash].map(async ([hash, torrent]) => {
    try {
      await client.removeTorrent(hash, deleteFiles);
    } catch {
      return false;
    }
    returnSpace(dir, torrent);
    return true;
  }));
  return removed.filter(Boolean).length;
}

/** What qBittorrent itself answers when it does not take a torrent. */
const REFUSALS = [undefined, 400, 409, 415];

/** True when qBittorrent said no or was never reached. A lost answer proves neither,
 * nor does an error that something in between could have made up. */
export function refusedAdd(error: unknown): boolean {
  return error instanceof UpstreamError && (error.undelivered || error.kind === "unauthorized" ||
    (error.kind === "http" && REFUSALS.includes(error.status)));
}

type GrabClient = Pick<ReturnType<typeof createQbittorrentClient>,
  "getDefaultSavePath" | "ensureCategory" | "getTorrents" | "addTorrent" | "addTags">;

export interface DirectGrabOptions {
  client?: GrabClient;
  actor?: AuthUser;
  quota?: GrabQuota;
}

export interface DirectReleaseSource {
  guid?: string;
  title?: string;
  infoHash?: string;
  downloadUrl?: string;
  magnetUrl?: string;
  /** Release size in bytes; 0 when unknown. */
  size?: number;
}

/** The part of a show a download contains; no episodes means whole seasons. */
export interface DownloadCoverage {
  seasonNumbers: number[];
  episodeNumbers: number[];
}

export interface DirectGrabTarget {
  kind: "movie" | "series";
  arrId: number;
  title: string;
  year?: number;
  /** Season for single-season and episode downloads. */
  seasonNumber?: number;
  /** A pack covering more than one season goes in the show folder itself. */
  multiSeason?: boolean;
  /** What the release contains, when its folder does not already say so. */
  coverage?: DownloadCoverage;
  /** Existing arr folder, when the caller already loaded it. */
  libraryPath?: string;
}

export interface DirectGrabResult {
  title: string;
  /** Where qBittorrent downloads it; churn imports it into the library from there. */
  savePath: string;
  /** True when the same torrent was already present in qBittorrent. */
  alreadyDownloading: boolean;
}

/**
 * qBittorrent can fetch the Prowlarr download URL directly because both
 * containers share gluetun's network namespace. Magnet URLs are used first so
 * no HTTP fetch is needed. A bare HTTP GUID is only a landing page, not a file.
 */
export function isDirectDownloadTorrent(torrent: QbittorrentTorrent): boolean {
  return splitTags(torrent.tags).includes(DIRECT_DOWNLOAD_TAG);
}

/** Status line for a finished direct download that is not playable yet. */
export function finishedDirectDownloadMessage(
  torrent: QbittorrentTorrent,
  arrName: "Sonarr" | "Radarr",
): string {
  const tags = splitTags(torrent.tags);
  if (tags.includes(DIRECT_IMPORT_FAILED_TAG)) {
    return `Download finished, but ${arrName} could not import it into the library.`;
  }
  if (tags.includes(DIRECT_IMPORT_TAG)) {
    return `Download finished in qBittorrent. ${arrName} is importing it into the library.`;
  }
  return "Download finished in qBittorrent. Jellyfin has not indexed it yet.";
}

/** Stable media link stored on the torrent so hash-named magnets stay attached. */
export function mediaDownloadTag(kind: "movie" | "series", arrId: number): string {
  return `churn-${kind}-${arrId}`;
}

export function parseMediaDownloadTag(
  tags: string | undefined,
): { kind: "movie" | "series"; arrId: number } | undefined {
  for (const tag of splitTags(tags)) {
    const match = MEDIA_TAG_PATTERN.exec(tag);
    if (!match) {
      continue;
    }
    const arrId = Number.parseInt(match[2] ?? "", 10);
    if (Number.isSafeInteger(arrId) && arrId > 0) {
      return { kind: match[1] === "movie" ? "movie" : "series", arrId };
    }
  }
  return undefined;
}

/**
 * What release search worked out about a download, kept on the torrent because
 * its name may not say: "[Group] Show - 30" is season 2, episode 2. A single
 * whole season needs no tag; the `Season N` folder it is saved in names it.
 */
export function coverageTag(coverage: DownloadCoverage | undefined): string | undefined {
  if (
    !coverage ||
    coverage.seasonNumbers.length === 0 ||
    (coverage.seasonNumbers.length === 1 && coverage.episodeNumbers.length === 0)
  ) {
    return undefined;
  }
  const episodes =
    coverage.episodeNumbers.length > 0 ? `-e${coverage.episodeNumbers.join("+")}` : "";
  return `churn-covers-s${coverage.seasonNumbers.join("+")}${episodes}`;
}

export function parseCoverageTag(tags: string | undefined): DownloadCoverage | undefined {
  for (const tag of splitTags(tags)) {
    const match = COVERAGE_TAG_PATTERN.exec(tag);
    if (match?.[1]) {
      return {
        seasonNumbers: match[1].split("+").map(Number),
        episodeNumbers: match[2]?.split("+").map(Number) ?? [],
      };
    }
  }
  return undefined;
}

export function directDownloadSource(release: DirectReleaseSource): string | undefined {
  const magnet = release.magnetUrl?.trim();
  if (magnet) {
    return magnet;
  }
  const downloadUrl = release.downloadUrl?.trim();
  if (downloadUrl) {
    return downloadUrl;
  }
  const guid = release.guid?.trim();
  return guid?.toLowerCase().startsWith("magnet:") ? guid : undefined;
}

export async function grabTorrentDirect(
  config: AppConfig,
  release: DirectReleaseSource,
  target: DirectGrabTarget,
  options: DirectGrabOptions = {},
): Promise<DirectGrabResult> {
  if (!config.qbittorrent.apiKey) {
    throw new ApiError(
      503,
      "qbittorrent_unconfigured",
      "Set QBITTORRENT_API_KEY or keep the seeded qBittorrent config file",
    );
  }

  const url = directDownloadSource(release);
  if (!url) {
    throw new ApiError(
      409,
      "release_download_unavailable",
      "That result does not include a torrent or magnet URL",
    );
  }

  const client = options.client ?? createQbittorrentClient(config.qbittorrent, config.requestTimeoutMs);
  const category = directDownloadCategory(target.kind);
  const savePath = await resolveDownloadPath(client, category);
  const mediaTag = mediaDownloadTag(target.kind, target.arrId);
  const ownerTag = options.actor ? mediaOwnerTag(options.actor.id) : undefined;
  const coversTag = coverageTag(target.coverage);
  const existing = await findExistingTorrent(client, release, false);
  if (existing) {
    await tagExistingTorrent(client, existing, missingTags(existing, mediaTag, ownerTag, coversTag));
    return {
      title: release.title?.trim() || target.title,
      savePath,
      alreadyDownloading: true,
    };
  }

  const bytes = release.size ?? 0;
  const request = REQUEST_TAG_PREFIX + randomUUID();
  const ticket = options.quota && options.actor &&
    await options.quota.reserve(options.actor, bytes, request) ? request : undefined;
  try {
    // qBittorrent creates a missing category on add as well; creating it
    // first just makes that explicit, so a failure here must not stop the grab.
    await client.ensureCategory(category).catch(() => undefined);
    await client.addTorrent({
      url,
      savePath,
      category,
      tags: [
        DIRECT_DOWNLOAD_TAG,
        DIRECT_IMPORT_TAG,
        mediaTag,
        ...(ownerTag ? [ownerTag] : []),
        ...(coversTag ? [coversTag] : []),
        ...(ticket ? [ticket] : []),
      ],
      // The torrent downloads and seeds in the download folder, like an arr
      // grab. Once it finishes, churn has the arr import a copy into the
      // library (direct-import.ts), so the library file can be renamed,
      // upgraded or repackaged while the torrent keeps seeding.
      contentLayout: "Original",
      autoTMM: false,
    });
  } catch (error) {
    // After a lost answer the hold stays until its outcome is known (download-holds.ts).
    const refused = refusedAdd(error);
    if (ticket && options.actor && refused) {
      options.quota?.release(options.actor.id, bytes, ticket);
    }
    // qBittorrent reports a duplicate add as a failure. Re-check after the
    // failed add so a double click still behaves like the first click.
    const current = await findExistingTorrent(client, release, true);
    if (current) {
      // A hash can be in the queue only once, so this torrent stands for the
      // request. A title alone proves nothing.
      const same = ticket && !refused && options.actor &&
        [current.hash, current.infohash_v1, current.infohash_v2].map(normalizeInfoHash).includes(normalizeInfoHash(release.infoHash) || "none");
      // Somebody else's download is charged to them. Any other keeps this hold.
      const theirs = same && hasOwnerTag(current.tags) && !ownerTagMatches(current.tags, options.actor!.id);
      if (theirs) options.quota?.release(options.actor!.id, bytes, ticket);
      await tagExistingTorrent(client, current, [
        ...missingTags(current, mediaTag, ownerTag, coversTag),
        ...(same && !theirs && !requestTickets(current).includes(ticket) ? [ticket] : []),
      ]);
      return {
        title: release.title?.trim() || target.title,
        savePath,
        alreadyDownloading: true,
      };
    }
    throw directGrabError(error);
  }

  return {
    title: release.title?.trim() || target.title,
    savePath,
    alreadyDownloading: false,
  };
}

/** Tags this torrent lacks; an owner tag is only added when none is present. */
function missingTags(
  torrent: QbittorrentTorrent,
  mediaTag: string,
  ownerTag: string | undefined,
  coversTag: string | undefined,
): string[] {
  const present = splitTags(torrent.tags);
  return [
    mediaTag,
    ...(ownerTag && !hasOwnerTag(torrent.tags) ? [ownerTag] : []),
    ...(coversTag && !parseCoverageTag(torrent.tags) ? [coversTag] : []),
  ].filter((tag) => !present.includes(tag));
}

export function directGrabError(error: unknown): unknown {
  if (error instanceof ApiError) {
    return error;
  }
  if (error instanceof UpstreamError) {
    return new ApiError(
      502,
      "qbittorrent_grab_failed",
      `Could not send that release to qBittorrent: ${error.message}`,
    );
  }
  return new ApiError(
    502,
    "qbittorrent_grab_failed",
    `Could not send that release to qBittorrent: ${errorMessage(error)}`,
  );
}

/**
 * `<default save path>/<category>`, the folder qBittorrent itself would use for
 * the category. Asked of qBittorrent so a changed default is respected.
 */
async function resolveDownloadPath(
  client: Pick<ReturnType<typeof createQbittorrentClient>, "getDefaultSavePath">,
  category: string,
): Promise<string> {
  let root = DEFAULT_DOWNLOAD_ROOT;
  try {
    const answer = (await client.getDefaultSavePath()).trim();
    if (path.posix.isAbsolute(answer)) {
      root = answer;
    }
  } catch {
    // The add itself will fail if qBittorrent is down; otherwise the installer default holds.
  }
  return path.posix.join(root, category);
}

async function findExistingTorrent(
  client: GrabClient,
  release: DirectReleaseSource,
  allowTitleMatch: boolean,
): Promise<QbittorrentTorrent | undefined> {
  let torrents: QbittorrentTorrent[];
  try {
    torrents = await client.getTorrents();
  } catch {
    return undefined;
  }

  const wantedHash = normalizeInfoHash(release.infoHash);
  if (wantedHash) {
    const match = torrents.find((torrent) =>
      [torrent.hash, torrent.infohash_v1, torrent.infohash_v2]
        .map(normalizeInfoHash)
        .includes(wantedHash),
    );
    if (match) {
      return match;
    }
  }

  if (!allowTitleMatch) {
    return undefined;
  }
  const wantedTitle = normalizeTitle(release.title);
  if (wantedTitle.length < 16) {
    return undefined;
  }
  return torrents.find((torrent) => normalizeTitle(torrent.name) === wantedTitle);
}

function normalizeTitle(value: string | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

async function tagExistingTorrent(
  client: GrabClient,
  torrent: QbittorrentTorrent,
  tags: string[],
): Promise<void> {
  if (tags.length === 0) {
    return;
  }
  const hash = [torrent.hash, torrent.infohash_v1, torrent.infohash_v2]
    .map(normalizeInfoHash)
    .find((value) => value !== "");
  if (!hash) {
    return;
  }
  try {
    await client.addTags([hash], tags);
  } catch {
    // The torrent already exists; a failed tag must not turn a duplicate grab
    // into an error. The normal title matcher still works for named torrents.
  }
}

/** The part of the qBittorrent client the category migration needs. */
export interface DirectCategoryClient {
  ensureCategory(category: string): Promise<void>;
  setCategory(hashes: string[], category: string): Promise<void>;
}

/**
 * Move direct downloads that older churn versions filed under an arr category
 * ("tv"/"movies") to churn's own categories, so the arr stops importing them.
 * Files stay put: churn adds torrents with automatic management off. Returns
 * the hashes it moved. Torrents churn did not add are never touched.
 */
export async function migrateDirectDownloadCategories(
  client: DirectCategoryClient,
  torrents: QbittorrentTorrent[],
): Promise<string[]> {
  const byCategory = new Map<string, string[]>();
  for (const torrent of torrents) {
    if (!isDirectDownloadTorrent(torrent)) {
      continue;
    }
    const target = LEGACY_DIRECT_CATEGORIES[(torrent.category ?? "").trim()];
    const hash = normalizeInfoHash(torrent.hash ?? torrent.infohash_v1);
    if (!target || !hash) {
      continue;
    }
    const hashes = byCategory.get(target) ?? [];
    hashes.push(hash);
    byCategory.set(target, hashes);
  }

  const moved: string[] = [];
  for (const [category, hashes] of byCategory) {
    await client.ensureCategory(category);
    await client.setCategory(hashes, category);
    moved.push(...hashes);
  }
  return moved;
}
