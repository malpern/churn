import path from "node:path";
import { mapUntil } from "./concurrency.js";
import type { AppConfig } from "./config.js";
import {
  DIRECT_IMPORTED_TAG,
  DIRECT_IMPORT_FAILED_TAG,
  DIRECT_IMPORT_TAG,
  addedAt,
  isDirectDownloadTorrent,
  ownerTagMatches,
  parseMediaDownloadTag,
  requestTickets,
} from "./direct-grab.js";
import { copyOf, downloadHolds, hasHolds, type ImportEvidence } from "./download-holds.js";
import { isCompletedTorrent } from "./download-import.js";
import {
  createQbittorrentClient,
  normalizeInfoHash,
  type QbittorrentTorrent,
  type QbittorrentTorrentFile,
} from "./upstream/qbittorrent.js";
import {
  createArrClient,
  type ArrServiceId,
  type ServarrCommand,
  type ServarrHistoryRecord,
  type ServarrManualImportItem,
} from "./upstream/servarr.js";
import { errorMessage } from "./upstream/states.js";

/**
 * Imports finished direct downloads into the library through Sonarr or Radarr.
 * See DIRECT_IMPORT_TAG in direct-grab.ts for the tags that track each one.
 */
export const DIRECT_IMPORT_MAX_ATTEMPTS = 3;
/** Wait between failed attempts: the arr or the media drive may be back by then. */
export const DEFAULT_IMPORT_RETRY_MS = 2 * 60_000;
/** An import still running after this long counts as failed. */
export const DEFAULT_IMPORT_TIMEOUT_MS = 2 * 60 * 60_000;
/** At most this many imports start per poll, so a backlog reaches the arr gradually. */
const STARTS_PER_POLL = 2;

/** One file of a `ManualImport` command. */
export interface DirectImportFile {
  path: string;
  seriesId?: number;
  episodeIds?: number[];
  movieId?: number;
  quality?: unknown;
  languages?: unknown;
  releaseGroup?: string;
  indexerFlags?: number;
  releaseType?: string;
}

/** What the import should leave behind, checked once the arr reports success. */
export interface DirectImportTarget {
  service: ArrServiceId;
  arrId: number;
  /** Sonarr only: the episodes the files were matched to. */
  episodeIds: number[];
}

/** File id per movie or episode; `undefined` when it has no file. */
export type DirectImportFileIds = Map<number, number | undefined>;

export interface DirectImporterDeps {
  fileNames(hash: string): Promise<string[]>;
  preview(
    service: ArrServiceId,
    input: { folder: string; seriesId?: number; movieId?: number },
  ): Promise<ServarrManualImportItem[]>;
  /** Sends `ManualImport` in copy mode and returns the queued command. */
  start(service: ArrServiceId, files: DirectImportFile[]): Promise<ServarrCommand>;
  command(service: ArrServiceId, id: number): Promise<ServarrCommand>;
  fileIds(target: DirectImportTarget): Promise<DirectImportFileIds>;
  /** Without it, held space is returned only when a download stays idle. */
  history?: ImportHistory;
  addTags(hash: string, tags: string[]): Promise<void>;
  removeTags(hash: string, tags: string[]): Promise<void>;
}

export interface DirectImporterOptions {
  deps?: Partial<DirectImporterDeps>;
  now?: () => number;
  retryMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export interface DirectImporter {
  /** Start, follow and retry imports for the torrents qBittorrent lists now. */
  poll(torrents: QbittorrentTorrent[]): Promise<void>;
}

interface ImportState {
  attempts: number;
  nextTryAt: number;
  running?: {
    service: ArrServiceId;
    commandId: number;
    startedAt: number;
    target: DirectImportTarget;
    before: DirectImportFileIds;
  };
}

function splitTags(tags: string | undefined): string[] {
  return (tags ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

/** True for a direct download that churn imports itself (see DIRECT_IMPORT_TAG). */
export function isImportedDirectDownload(torrent: QbittorrentTorrent): boolean {
  return isDirectDownloadTorrent(torrent) && splitTags(torrent.tags).includes(DIRECT_IMPORT_TAG);
}

/** A finished direct download whose import has not been sent or has not given up. */
export function awaitsDirectImport(torrent: QbittorrentTorrent): boolean {
  if (!isImportedDirectDownload(torrent) || !isCompletedTorrent(torrent)) {
    return false;
  }
  const tags = splitTags(torrent.tags);
  return !tags.includes(DIRECT_IMPORTED_TAG) && !tags.includes(DIRECT_IMPORT_FAILED_TAG);
}

/**
 * The files of a manual-import preview that belong to the grabbed title. Samples
 * are left out. Other rejections are not: the user picked this release, and the
 * arr's own manual import lets a person override them the same way.
 */
export function importableFiles(
  items: ServarrManualImportItem[],
  kind: "movie" | "series",
  arrId: number,
): DirectImportFile[] {
  const files: DirectImportFile[] = [];
  for (const item of items) {
    const filePath = item.path;
    if (!filePath || (item.rejections ?? []).some((r) => /\bsample\b/i.test(r.reason ?? ""))) {
      continue;
    }
    const extra = {
      ...(item.quality !== undefined ? { quality: item.quality } : {}),
      ...(item.languages !== undefined ? { languages: item.languages } : {}),
      ...(item.releaseGroup ? { releaseGroup: item.releaseGroup } : {}),
      ...(typeof item.indexerFlags === "number" ? { indexerFlags: item.indexerFlags } : {}),
      ...(item.releaseType ? { releaseType: item.releaseType } : {}),
    };
    if (kind === "movie") {
      if (item.movie?.id === arrId) {
        files.push({ path: filePath, movieId: arrId, ...extra });
      }
      continue;
    }
    const episodeIds = (item.episodes ?? [])
      .map((episode) => episode.id)
      .filter((id): id is number => typeof id === "number");
    if (item.series?.id === arrId && episodeIds.length > 0) {
      files.push({ path: filePath, seriesId: arrId, episodeIds, ...extra });
    }
  }
  return files;
}

/** True when every target now has a file that differs from the one it had before. */
export function importLanded(
  before: DirectImportFileIds,
  after: DirectImportFileIds,
): boolean {
  if (after.size === 0) {
    return false;
  }
  for (const [id, fileId] of after) {
    if (fileId === undefined || fileId === before.get(id)) {
      return false;
    }
  }
  return true;
}

/**
 * True when a history record is this download's own import of one file. The arr
 * leaves out the download id when it did not start the download itself; the
 * source path and the size then name the file: a path can be used again, but it
 * holds one file at a time. So downloads that wait for the same path, movie or
 * episode, and size have one file between them, and one record settles them all.
 * Without a path, the record names a file only when it is the only one expected
 * for that movie or episode.
 */
function isImportOf(
  record: ServarrHistoryRecord,
  sent: ImportEvidence,
  [id, source, since, size]: ImportEvidence["files"][number],
): boolean {
  const path = record.data?.droppedPath;
  const known = typeof record.downloadId === "string" ? record.downloadId : "";
  return Date.parse(record.date ?? "") >= Date.parse(since) &&
    (!known || normalizeInfoHash(known) === sent.downloadId) &&
    (known !== "" || (size !== undefined && Number(record.data?.size) === size)) &&
    (path ? path === source : Boolean(known) && sent.files.filter((file) => file[0] === id).length === 1);
}

/** Reads what an arr imported since a time. */
export type ImportHistory = (service: ArrServiceId, since: string) => Promise<ServarrHistoryRecord[]>;

/**
 * Return the space held for what the arr has imported, file by file. Only
 * its history says which download a library file came from: another release of
 * the same title settles nothing. It works from what was saved with each hold,
 * so a restart or a failed write only delays it. Returns the owners
 * whose held space may be in the library already, because a history could not be
 * read or a landed file has no known size.
 */
export async function settleImports(dir: string, history: ImportHistory): Promise<Set<string>> {
  const unsettled = new Set<string>();
  if (!hasHolds(dir)) {
    return unsettled;
  }
  const holds = downloadHolds(dir);
  const sent = holds.imports();
  const landed: [ticket: string, evidence: ImportEvidence, files: ImportEvidence["files"]][] = [];
  // One request per service, however many imports are outstanding.
  await Promise.all((["sonarr", "radarr"] as const).map(async (service) => {
    const own = sent.filter(([, evidence]) => evidence.service === service);
    const since = own.flatMap(([, evidence]) => evidence.files.map((file) => file[2])).sort()[0];
    if (!since) {
      return;
    }
    const records = await history(service, since).catch(() => undefined);
    if (!Array.isArray(records)) {
      // The arr may be restarting. The hold stays until it answers or idles out.
      for (const [, , owner] of own) {
        unsettled.add(owner);
      }
      return;
    }
    const imported = new Map<number | undefined, ServarrHistoryRecord[]>();
    for (const record of records) {
      if (record?.eventType === "downloadFolderImported") {
        const id = service === "radarr" ? record.movieId : record.episodeId;
        imported.set(id, [...(imported.get(id) ?? []), record]);
      }
    }
    for (const [ticket, evidence, owner] of own) {
      const arrived = evidence.files.filter((file) => file[4] ||
        imported.get(file[0])?.some((record) => isImportOf(record, evidence, file)));
      if (arrived.length > 0) {
        landed.push([ticket, evidence, arrived]);
      }
    }
  }));
  if (landed.length > 0) {
    for (const owner of holds.landed(landed)) {
      unsettled.add(owner);
    }
  }
  return unsettled;
}

/**
 * Return the space of requests that joined a torrent whose import was sent before
 * them, for which nothing was saved: it can be older than these records. The
 * history says how much came from that torrent since it was added. `asked` is when
 * the torrents were listed. Returns the owners for whom it could not be told.
 */
export async function settleJoined(dir: string, torrents: QbittorrentTorrent[], asked: number, history: ImportHistory,
  files: (hash: string) => Promise<QbittorrentTorrentFile[]>, timeUp: (signal: AbortSignal) => Promise<unknown>): Promise<Set<string>> {
  const unsettled = new Set<string>();
  const holds = downloadHolds(dir);
  const bare = hasHolds(dir) ? holds.bare() : new Map<string, string>();
  const joined = (bare.size ? torrents : []).flatMap((torrent) => {
    if (typeof torrent?.tags !== "string") return [];
    const sent = torrent.tags.split(",").some((tag) => tag.trim() === DIRECT_IMPORTED_TAG);
    // A failed attempt loses its mark, but may have brought in a part.
    if (!sent && !isCompletedTorrent(torrent)) return [];
    const link = parseMediaDownloadTag(torrent.tags);
    const { save_path: folder } = torrent;
    const since = addedAt(torrent);
    const tickets = requestTickets(torrent).filter((ticket) => bare.has(ticket) && ownerTagMatches(torrent.tags, bare.get(ticket)!));
    const hashes = [torrent.hash, torrent.infohash_v1, torrent.infohash_v2].map(normalizeInfoHash).filter(Boolean);
    return link && since && folder && tickets.length ? [{ hashes, link, since, folder, tickets, sent }] : [];
  });
  await Promise.all((["sonarr", "radarr"] as const).map(async (service) => {
    const own = joined.filter(({ link }) => (link.kind === "movie") === (service === "radarr"));
    if (own.length === 0) return;
    const credit = ({ hashes, since, tickets }: (typeof own)[number], landed: ReadonlyMap<string, number>) => {
      for (const ticket of tickets) {
        if (!holds.credit(ticket, copyOf(hashes[0]!, since), landed, asked)) unsettled.add(bare.get(ticket)!);
      }
    };
    const records = await history(service, new Date(Math.min(...own.map(({ since }) => since))).toISOString()).catch(() => undefined);
    if (!Array.isArray(records)) {
      for (const one of own) {
        // What another copy brought in is no longer true, whatever this one did.
        credit(one, new Map());
        for (const ticket of one.tickets) unsettled.add(bare.get(ticket)!);
      }
      return;
    }
    const imports = own.map((one) => {
      const { hashes, link, since, folder, tickets, sent } = one;
      const landed = new Map<string, number>();
      const unnamed = new Map<string, number>();
      const unsized = new Map<string, boolean>();
      let vague = false;
      for (const record of records) {
        if (record?.eventType !== "downloadFolderImported" || !(Date.parse(record.date ?? "") >= since)) continue;
        const known = typeof record.downloadId === "string" ? record.downloadId : "";
        const named = hashes.includes(normalizeInfoHash(known) || "none");
        // A torrent can have the tags of two titles. Its own id is enough.
        if (known ? !named : (service === "radarr" ? record.movieId : record.seriesId) !== link.arrId) continue;
        const source = record.data?.droppedPath;
        const size = Number(record.data?.size);
        if (!source) vague = true;
        else if (!(size > 0)) unsized.set(source, named || unsized.get(source) === true);
        else (named ? landed : unnamed).set(source, size);
      }
      return { one, hash: hashes[0]!, folder, tickets, sent, landed, unnamed, unsized, vague };
    });
    // Releases can share a folder, so without a download id only the torrent's own
    // list says which files are its own. It also has the size that a record lacks.
    const unclear = imports.filter(({ unnamed, unsized }) => unnamed.size + unsized.size > 0);
    const lists = await mapUntil(unclear, 6, timeUp, ({ hash }) => files(hash));
    for (const [index, one] of unclear.entries()) {
      const members = lists[index];
      if (!Array.isArray(members)) {
        one.vague = true;
        continue;
      }
      const { folder, landed, unnamed, unsized } = one;
      for (const { name, size } of members) {
        const source = name ? path.posix.join(folder, name) : "";
        if (size !== undefined && (unnamed.get(source) === size || (size > 0 && unsized.get(source)))) landed.set(source, size);
        // It may be this file, or one that had its path before.
        else if (unsized.get(source) === false) one.vague = true;
      }
      if ([...unsized].some(([source, named]) => named && !landed.has(source))) one.vague = true;
    }
    for (const { tickets, vague, sent, landed } of imports) {
      // The library has a file just before the history says so.
      if (vague || (sent && landed.size === 0)) for (const ticket of tickets) unsettled.add(bare.get(ticket)!);
    }
    for (const { one, landed } of imports) credit(one, landed);
  }));
  return unsettled;
}

export function createDirectImporter(
  config: AppConfig,
  options: DirectImporterOptions = {},
): DirectImporter {
  const deps: DirectImporterDeps = { ...defaultDeps(config), ...options.deps };
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? DEFAULT_IMPORT_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS;
  const log = options.log ?? (() => undefined);
  const states = new Map<string, ImportState>();

  async function poll(torrents: QbittorrentTorrent[]): Promise<void> {
    const present = new Set<string>();
    let starts = 0;
    for (const torrent of torrents) {
      const hash = normalizeInfoHash(torrent.hash ?? torrent.infohash_v1);
      if (!hash || !isImportedDirectDownload(torrent)) {
        continue;
      }
      present.add(hash);
      const state = states.get(hash);
      if (state?.running) {
        await follow(hash, torrent, state);
        continue;
      }
      if (!awaitsDirectImport(torrent) || starts >= STARTS_PER_POLL) {
        continue;
      }
      if (state && now() < state.nextTryAt) {
        continue;
      }
      if (await start(hash, torrent, state ?? { attempts: 0, nextTryAt: 0 })) {
        starts += 1;
      }
    }
    for (const hash of states.keys()) {
      if (!present.has(hash)) {
        states.delete(hash);
      }
    }
    try {
      if (deps.history) {
        await settleImports(config.stateDir, deps.history);
      }
    } catch (error) {
      log(`direct import: could not settle held space yet: ${errorMessage(error)}`);
    }
  }

  /** Save which import would return the space held for this download. */
  function rememberImport(hash: string, torrent: QbittorrentTorrent, service: ArrServiceId, title: number, before: DirectImportFileIds, files: DirectImportFile[], sizes: Map<string, number>): void {
    const tickets = requestTickets(torrent);
    if (!tickets.length || !hasHolds(config.stateDir)) {
      return;
    }
    // The history keeps whole seconds.
    const since = new Date(Math.floor(now() / 1000) * 1000).toISOString();
    const evidence: ImportEvidence = {
      service,
      downloadId: hash,
      title,
      before: [...before].map(([id, file]) => [id, file ?? null]),
      files: files.flatMap((file) =>
        (file.episodeIds ?? (file.movieId ? [file.movieId] : [])).map((id): ImportEvidence["files"][number] =>
          [id, file.path, since, sizes.get(file.path)])),
    };
    for (const ticket of tickets) {
      downloadHolds(config.stateDir).importing(ticket, evidence);
    }
  }

  /** Returns true when an import was sent to the arr. */
  async function start(
    hash: string,
    torrent: QbittorrentTorrent,
    state: ImportState,
  ): Promise<boolean> {
    const name = torrent.name?.trim() || hash;
    const link = parseMediaDownloadTag(torrent.tags);
    const folder = torrent.content_path;
    if (!link || !folder) {
      await giveUp(hash, name, "it has no media link or content path");
      return false;
    }
    const save = torrent.save_path;
    const relative = save ? path.posix.relative(save, folder) : undefined;
    if (!save || !path.posix.isAbsolute(save) || !path.posix.isAbsolute(folder) ||
        folder.split("/").includes("..") || save.split("/").includes("..") ||
        path.posix.resolve(save) === "/" || relative === undefined || relative === ".." || relative.startsWith("../")) {
      await giveUp(hash, name, "content path is not a distinct download inside the save folder");
      return false;
    }
    const service: ArrServiceId = link.kind === "movie" ? "radarr" : "sonarr";
    if (!config.services[service].apiKey) {
      return false;
    }

    let files: DirectImportFile[];
    let sizes: Map<string, number>;
    try {
      const names = (await deps.fileNames(hash)).filter(name => name && !path.posix.isAbsolute(name)
        && !name.split("/").some(part => !part || part === "." || part === ".."));
      const allowed = new Set(names.map(name => path.posix.join(save, name)));
      const single = names.length === 1 && (names[0] === relative || !relative);
      const location = single ? path.posix.join(save, names[0]!) : folder;
      if (!names.length) {
        await fail(hash, name, state, "no distinct completed download members yet");
        return false;
      }
      const items = (await previewFor(service, location, single))
        .filter(item => item.path && allowed.has(item.path));
      files = importableFiles(items, link.kind, link.arrId);
      sizes = new Map(items.flatMap((item) => item.path && item.size && item.size > 0 ? [[item.path, item.size]] : []));
      if (files.length === 0) {
        const reasons = items
          .flatMap((item) => (item.rejections ?? []).map((r) => r.reason))
          .filter(Boolean);
        await fail(hash, name, state, `${service} found nothing to import${
          reasons.length > 0 ? ` (${[...new Set(reasons)].join("; ")})` : ""
        }`);
        return false;
      }
    } catch (error) {
      await fail(hash, name, state, `${service} could not preview the import: ${errorMessage(error)}`);
      return false;
    }

    const target: DirectImportTarget = {
      service,
      arrId: link.arrId,
      episodeIds: [...new Set(files.flatMap((file) => file.episodeIds ?? []))],
    };
    let before: DirectImportFileIds;
    try {
      before = await deps.fileIds(target);
      try {
        // Without it, nothing could tell that this import landed.
        rememberImport(hash, torrent, service, target.arrId, before, files, sizes);
      } catch (error) {
        // Nothing is wrong with the download, so this does not use up an attempt.
        log(`direct import: ${name} waits, could not save its import: ${errorMessage(error)}`);
        states.set(hash, { ...state, nextTryAt: now() + retryMs });
        return false;
      }
      // Tag first: if churn stops between sending the import and tagging it,
      // the next start must not send the same import again.
      await deps.addTags(hash, [DIRECT_IMPORTED_TAG]);
    } catch (error) {
      await fail(hash, name, state, `could not prepare the import: ${errorMessage(error)}`);
      return false;
    }

    let command: ServarrCommand;
    try {
      // The history then says which download each file came from.
      command = await deps.start(service, files.map((file) => ({ ...file, downloadId: hash })));
    } catch (error) {
      await untag(hash);
      await fail(hash, name, state, `${service} refused the import: ${errorMessage(error)}`);
      return false;
    }
    if (typeof command.id !== "number") {
      // Accepted without an id to follow. The import history still triggers the
      // Jellyfin scan, so leave it tagged as imported.
      states.delete(hash);
      log(`direct import: sent ${name} to ${service}`);
      return true;
    }
    state.running = { service, commandId: command.id, startedAt: now(), target, before };
    states.set(hash, state);
    log(`direct import: sent ${name} to ${service} (${files.length} file${files.length === 1 ? "" : "s"})`);
    return true;
  }

  // A series/movie ID can make the arr inspect the existing library instead
  // of the download. Match the title locally, after restricting the paths.
  async function previewFor(service: ArrServiceId, folder: string, single: boolean): Promise<ServarrManualImportItem[]> {
    const root = path.posix.normalize(folder);
    if (!path.posix.isAbsolute(root) || root === "/") return [];
    const selected = (item: ServarrManualImportItem) => {
      const file = item.path;
      if (!file || !path.posix.isAbsolute(file) || file.split("/").includes("..")) return false;
      const relative = path.posix.relative(root, file);
      return relative !== ".." && !relative.startsWith("../");
    };
    // A single-file torrent can have its filename as content_path. Some
    // versions accept only a directory. Never submit its siblings.
    if (single) {
      const exact = (item: ServarrManualImportItem) => selected(item) && path.posix.normalize(item.path!) === root;
      const direct = await deps.preview(service, { folder: root }).catch(() => []);
      if (direct.some(exact)) return direct.filter(exact);
      const parent = path.posix.dirname(root);
      if (parent === "/") return [];
      return (await deps.preview(service, { folder: parent }))
        .filter(exact);
    }
    return (await deps.preview(service, { folder: root })).filter(selected);
  }

  async function follow(hash: string, torrent: QbittorrentTorrent, state: ImportState): Promise<void> {
    const running = state.running;
    if (!running) {
      return;
    }
    const name = torrent.name?.trim() || hash;
    let command: ServarrCommand;
    try {
      command = await deps.command(running.service, running.commandId);
    } catch {
      // The arr may be restarting; its queue keeps the command.
      if (now() - running.startedAt >= timeoutMs) {
        state.running = undefined;
        await untag(hash);
        await fail(hash, name, state, `${running.service} stopped answering about the import`);
      }
      return;
    }

    const status = (command.status ?? "").toLowerCase();
    if (status === "completed") {
      let after: DirectImportFileIds;
      try {
        after = await deps.fileIds(running.target);
      } catch {
        return;
      }
      state.running = undefined;
      if (importLanded(running.before, after)) {
        states.delete(hash);
        log(`direct import: ${name} is in the library`);
        return;
      }
      await untag(hash);
      await fail(hash, name, state, `${running.service} finished without importing it`);
      return;
    }
    if (["failed", "aborted", "cancelled", "orphaned"].includes(status)) {
      state.running = undefined;
      await untag(hash);
      await fail(hash, name, state, `${running.service} import ${status}${
        command.message ? `: ${command.message}` : ""
      }`);
      return;
    }
    if (now() - running.startedAt >= timeoutMs) {
      state.running = undefined;
      await untag(hash);
      await fail(hash, name, state, `${running.service} import did not finish in time`);
    }
  }

  async function fail(hash: string, name: string, state: ImportState, reason: string): Promise<void> {
    state.attempts += 1;
    state.nextTryAt = now() + retryMs;
    states.set(hash, state);
    if (state.attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) {
      await giveUp(hash, name, reason);
      return;
    }
    log(`direct import: ${name} failed (attempt ${state.attempts}): ${reason}`);
  }

  async function giveUp(hash: string, name: string, reason: string): Promise<void> {
    log(`direct import: giving up on ${name}: ${reason}`);
    try {
      await deps.addTags(hash, [DIRECT_IMPORT_FAILED_TAG]);
      states.delete(hash);
    } catch {
      // Keep the state; the next poll tries to tag it again.
    }
  }

  async function untag(hash: string): Promise<void> {
    try {
      await deps.removeTags(hash, [DIRECT_IMPORTED_TAG]);
    } catch {
      // Without the tag removed the retry waits for a restart; nothing breaks.
    }
  }

  return { poll };
}

export function completedNames(files: QbittorrentTorrentFile[]): string[] {
  return files.filter(file => typeof file.priority === "number" && file.priority > 0 && file.progress === 1)
    .map(file => file.name ?? "");
}

/** The library file that each movie or episode of a title has now. */
export async function libraryFileIds(
  arr: (service: ArrServiceId) => ReturnType<typeof createArrClient>,
  target: Pick<DirectImportTarget, "service" | "arrId" | "episodeIds">,
): Promise<DirectImportFileIds> {
  const ids: DirectImportFileIds = new Map();
  if (target.service === "radarr") {
    const movie = await arr("radarr").getMovie(target.arrId);
    ids.set(target.arrId, movie.hasFile ? (movie.movieFile?.id ?? -1) : undefined);
    return ids;
  }
  const wanted = new Set(target.episodeIds);
  for (const episode of await arr("sonarr").getEpisodes(target.arrId)) {
    if (typeof episode.id === "number" && wanted.has(episode.id)) {
      ids.set(
        episode.id,
        episode.hasFile ? (episode.episodeFileId ?? -1) : undefined,
      );
    }
  }
  return ids;
}

function defaultDeps(config: AppConfig): DirectImporterDeps {
  const arr = (service: ArrServiceId) =>
    createArrClient(service, config.services[service], Math.max(config.requestTimeoutMs, 10_000));
  const qbittorrent = () => createQbittorrentClient(config.qbittorrent, config.requestTimeoutMs);
  return {
    fileNames: async hash => completedNames(await qbittorrent().getTorrentFiles(hash)),
    preview: (service, input) => arr(service).previewManualImport(input),
    start: async (service, files) =>
      (await arr(service).runCommand({
        name: "ManualImport",
        // Copy leaves the download in place to seed. The arr hardlinks instead
        // when its "Use Hardlinks instead of Copy" setting is on and it can.
        importMode: "copy",
        files,
      })) as ServarrCommand,
    command: (service, id) => arr(service).getCommand(id),
    fileIds: (target) => libraryFileIds(arr, target),
    history: (service, since) => arr(service).getImportsSince(since),
    addTags: (hash, tags) => qbittorrent().addTags([hash], tags),
    removeTags: (hash, tags) => qbittorrent().removeTags([hash], tags),
  };
}
