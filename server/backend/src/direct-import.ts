import path from "node:path";
import type { AppConfig } from "./config.js";
import {
  DIRECT_IMPORTED_TAG,
  DIRECT_IMPORT_FAILED_TAG,
  DIRECT_IMPORT_TAG,
  isDirectDownloadTorrent,
  parseMediaDownloadTag,
  requestTicket,
} from "./direct-grab.js";
import { downloadHolds, hasHolds } from "./download-holds.js";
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

const targetIds = (target: DirectImportTarget) =>
  target.service === "radarr" ? [target.arrId] : target.episodeIds;

/** What settling an import reads from the arr. */
export type ImportReader = Pick<DirectImporterDeps, "command" | "fileIds">;

/**
 * Return the space held for every import that finished and shows in the library.
 * The command is the one sent for that download, so another release of the same
 * title settles nothing. It works from the evidence saved with each hold, so a
 * restart or a failed write only delays it. `seen` adds tickets whose files were
 * there earlier, in case they have been deleted since.
 */
export async function settleImports(
  dir: string,
  arr: ImportReader,
  seen: Iterable<string> = [],
): Promise<void> {
  if (!hasHolds(dir)) {
    return;
  }
  const holds = downloadHolds(dir);
  const landed = new Set(seen);
  await Promise.all(holds.imports().map(async ([ticket, sent]) => {
    try {
      const command = await arr.command(sent.service, sent.commandId);
      const before = new Map(sent.before.map(([id, fileId]) => [id, fileId ?? undefined]));
      if (command.status?.toLowerCase() !== "completed") {
        return;
      }
      const after = await arr.fileIds(sent);
      // A partial answer proves nothing about the files it leaves out.
      if (![...before.keys()].every((id) => after.has(id))) {
        return;
      }
      if (importLanded(before, after)) {
        landed.add(ticket);
      } else {
        // Otherwise a later release of the same title would settle this one.
        holds.importFailed(ticket, sent);
      }
    } catch {
      // The arr may be restarting. The hold stays until it answers or idles out.
    }
  }));
  if (landed.size > 0) {
    holds.release(landed);
  }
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
  /** Request tickets whose import was seen in the library but not settled yet. */
  const landed = new Set<string>();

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
      await settleImports(config.stateDir, deps, landed);
      landed.clear();
    } catch (error) {
      log(`direct import: could not settle held space yet: ${errorMessage(error)}`);
    }
  }

  /** Save what a sent import should change, for every file it should change. */
  function rememberImport(torrent: QbittorrentTorrent, target: DirectImportTarget, before: DirectImportFileIds, commandId: number): void {
    const ticket = requestTicket(torrent);
    const ids = targetIds(target);
    if (!ticket || ids.length === 0) {
      return;
    }
    try {
      downloadHolds(config.stateDir).importing(ticket, {
        ...target, commandId, before: ids.map((id) => [id, before.get(id) ?? null]),
      });
    } catch (error) {
      log(`direct import: could not save what the import changes: ${errorMessage(error)}`);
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
      // Tag first: if churn stops between sending the import and tagging it,
      // the next start must not send the same import again.
      await deps.addTags(hash, [DIRECT_IMPORTED_TAG]);
    } catch (error) {
      await fail(hash, name, state, `could not prepare the import: ${errorMessage(error)}`);
      return false;
    }

    let command: ServarrCommand;
    try {
      command = await deps.start(service, files);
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
    rememberImport(torrent, target, before, command.id);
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
        const ticket = requestTicket(torrent);
        if (ticket && targetIds(running.target).every((id) => after.has(id))) {
          landed.add(ticket);
        }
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

/** Reads import commands, and which library files a title has now. */
export function importReader(config: AppConfig, timeoutMs = config.requestTimeoutMs): ImportReader {
  const arr = (service: ArrServiceId) => createArrClient(service, config.services[service], timeoutMs);
  const fileIds: ImportReader["fileIds"] = async (target) => {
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
  };
  return { command: (service, id) => arr(service).getCommand(id), fileIds };
}

function defaultDeps(config: AppConfig): DirectImporterDeps {
  const timeoutMs = Math.max(config.requestTimeoutMs, 10_000);
  const arr = (service: ArrServiceId) => createArrClient(service, config.services[service], timeoutMs);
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
    ...importReader(config, timeoutMs),
    addTags: (hash, tags) => qbittorrent().addTags([hash], tags),
    removeTags: (hash, tags) => qbittorrent().removeTags([hash], tags),
  };
}
