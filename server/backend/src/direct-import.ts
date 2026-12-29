import { UpstreamError } from "./errors.js";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AppConfig } from "./config.js";
import {
  DIRECT_PENDING_TAG,
  DIRECT_IMPORTED_TAG,
  DIRECT_IMPORT_FAILED_TAG,
  hasImportMarker,
  failureReceipt, queueEntries, legacyOutstanding, recordLegacyRetry, migrateLegacyImports, validImportPermission, stillAuthorized, approved, importMetadata, boundTicket,
  isDirectDownloadTorrent,
  parseMediaDownloadTag,
} from "./direct-grab.js";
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
  type ServarrCommand, type ServarrHistoryRecord,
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
  downloadId?: string;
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
  history?(service:ArrServiceId, since:string):Promise<ServarrHistoryRecord[]>;
  commands?(service:ArrServiceId):Promise<ServarrCommand[]>;
  queue?(): Promise<QbittorrentTorrent[]>;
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

function transferKey(row: QbittorrentTorrent): string {
  const clean=(p?:string)=>p?.startsWith("/")&&!p.split("/").includes("..")?path.posix.resolve(p):p;
  return createHash("sha256").update(JSON.stringify([
    normalizeInfoHash(row.hash), normalizeInfoHash(row.infohash_v1), normalizeInfoHash(row.infohash_v2), row.category,clean(row.save_path),clean(row.content_path),importMetadata(row),
  ])).digest("hex");
}

function compatible(original: QbittorrentTorrent, current: QbittorrentTorrent): boolean {
  const sameBase = transferKey(original) === transferKey({...current,
    infohash_v1:original.infohash_v1, infohash_v2:original.infohash_v2});
  return sameBase && (["infohash_v1","infohash_v2"] as const).every(key => {
    const id = normalizeInfoHash(original[key]);
    return !id || /^0+$/.test(id) || id === normalizeInfoHash(current[key]);
  }) && validImportPermission(current);
}

interface ImportState {
  selection?: string;
  original: QbittorrentTorrent;
  attempts: number;
  nextTryAt: number;
  running?: {
    original: QbittorrentTorrent;
    service: ArrServiceId;
    dispatch: string;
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
  return isDirectDownloadTorrent(torrent) && hasImportMarker(torrent);
}

/** A finished direct download whose import has not been sent or has not given up. */
export function awaitsDirectImport(torrent: QbittorrentTorrent): boolean {
  if (!isImportedDirectDownload(torrent) || !isCompletedTorrent(torrent)) {
    return false;
  }
  const tags = splitTags(torrent.tags);
  return validImportPermission(torrent) && !tags.some(tag => tag.startsWith("churn-request-")) && !tags.includes(DIRECT_PENDING_TAG) && !tags.includes(DIRECT_IMPORTED_TAG) && !tags.includes(DIRECT_IMPORT_FAILED_TAG);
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
  if (after.size === 0 || before.size !== after.size) {
    return false;
  }
  for (const [id, fileId] of after) {
    if (!before.has(id) || fileId === undefined || fileId === before.get(id)) {
      return false;
    }
  }
  return true;
}

export function createDirectImporter(
  config: AppConfig,
  options: DirectImporterOptions = {},
): DirectImporter & {authorizeRetry(hash:string,media:string):Promise<void>} {
  const deps: DirectImporterDeps = { ...defaultDeps(config), ...options.deps };
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? DEFAULT_IMPORT_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS;
  const log = options.log ?? (() => undefined);


  // Only pre-dispatch or definitively failed attempts can be undone.
  // Persist the intent before changing the queue. No credentials or paths
  // from the download are stored in the journal.
  interface Journal {
    dispatch: string;
    metadata: string;
    ticket?: string;
    selection?:string;
    previewReplacement?: boolean;
    command?: {id:number; startedAt:number};
    completed?: boolean;
    infohash_v1?: string;
    infohash_v2?: string;
    recorded:number;
    acceptedUntil?: number;
    target?: DirectImportTarget;
    definitive?:boolean;
    before?: [number,number|null][];
    sources?: [number,string][];
  }
  const digest = (value:string) => createHash("sha256").update(value).digest("hex");
  // Changing a path, tag or optional alias must not hide an outstanding dispatch.
  const records = path.join(config.stateDir,"import-journal");
  const aliasFile = (id:string) => path.join(records,"alias-"+digest(id));
  const aliases = (row:QbittorrentTorrent) => [...new Set([row.hash,row.infohash_v1,row.infohash_v2]
    .map(normalizeInfoHash).filter(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) && !/^0+$/.test(id)))];

  // Publish the alias index before publishing the journal and before any
  // dispatch. Orphaned links have no effect without an outstanding record.
  function recordId(row:QbittorrentTorrent) {
    const found = new Set<string>();
    for (const id of aliases(row)) {
      for (const candidate of [digest(id),existsSync(aliasFile(id)) ? readFileSync(aliasFile(id),"utf8") : null]) {
        if (!candidate) continue;
        if (!/^[0-9a-f]{64}$/.test(candidate)) throw new Error("invalid import index");
        if (existsSync(path.join(records,"checked-"+candidate)) || existsSync(path.join(records,candidate)) || existsSync(path.join(records,"repair-"+candidate))) found.add(candidate);
      }
    }
    if (found.size > 1) throw new Error("conflicting import identities");
    return [...found][0] ?? digest(normalizeInfoHash(row.hash));
  }
  const journal = (row: QbittorrentTorrent) => path.join(records,recordId(row));
  const metadata = (row:QbittorrentTorrent) => transferKey({...row,infohash_v1:undefined,infohash_v2:undefined});

  // Rollback can clear the preparation journal. The retry budget for
  // this exact request survives that transition and a process restart.
  const repair = (row:QbittorrentTorrent) => path.join(records,"repair-" + recordId(row));
  async function formerFiles(t:DirectImportTarget, switched=true) {
    const files=await deps.fileIds(t).catch(e=>{
      if(switched && e instanceof UpstreamError && e.status===404) return null;
      throw e;
    });
    const ids=targetIds(t);
    if(!ids.length || files && ids.some(id=>!files.has(id))) throw Error("missing target");
    return files && ids.some(id=>files.get(id)!==undefined) ? files : null;
  }
  const targetIds = (t:DirectImportTarget) => t.service==="radarr"?[t.arrId]:t.episodeIds;
  const priorRepair = (row:QbittorrentTorrent):Journal => JSON.parse(readFileSync(repair(row),"utf8"));
  const budget = (row:QbittorrentTorrent) => path.join(config.stateDir,"import-retries",metadata(row));
  function selectionKey(allowed:Set<string>, files:DirectImportFile[]) {
    return digest(JSON.stringify([[...allowed].sort(),files.map(file =>
      JSON.stringify([file.path,file.movieId,[...(file.episodeIds ?? [])].sort()])).sort()]));
  }
  const checked = (row:QbittorrentTorrent) => path.join(records,"checked-"+recordId(row));
  const findRow=(rows:QbittorrentTorrent[],hash:string)=>queueEntries(rows).find(t=>normalizeInfoHash(t.hash)===hash);
  const stripFailure=(rows:QbittorrentTorrent[])=>rows.map(t=>typeof t?.tags==="string"
    ? {...t,tags:splitTags(t.tags).filter(tag=>tag!==DIRECT_IMPORT_FAILED_TAG).join(",")} : t);

  function evidence(row:QbittorrentTorrent):Journal[] {
    const file=checked(row)+".prior";
    return existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : [];
  }
  function keepEvidence(row:QbittorrentTorrent,saved:Journal) {
    const file=checked(row)+".prior";
    const prior=evidence(row).filter(old=>old.dispatch!==saved.dispatch);
    writeFileSync(file+".tmp",JSON.stringify([...prior,saved]),{mode:0o600,flush:true});
    renameSync(file+".tmp",file);
  }
  function retryState(row:QbittorrentTorrent): ImportState {
    const file = budget(row);
    const saved = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : {attempts:0,nextTryAt:0};
    if (!Number.isSafeInteger(saved.attempts) || saved.attempts < 0 || !Number.isFinite(saved.nextTryAt)) {
      throw new Error("invalid retry state");
    }
    const selection = existsSync(checked(row)) ? readFileSync(checked(row),"utf8") : saved.selection;
    return {original:row,selection,attempts:saved.attempts,nextTryAt:saved.nextTryAt};
  }

  function saveBudget(state:ImportState) {
    if (state.selection) {
      const file=checked(state.original);
      mkdirSync(records,{recursive:true});
      for (const id of aliases(state.original)) {
        const index=aliasFile(id);
        writeFileSync(index+".tmp",path.basename(file).slice("checked-".length),{mode:0o600,flush:true});
        renameSync(index+".tmp",index);
      }
      writeFileSync(file+".tmp",state.selection,{mode:0o600,flush:true});
      renameSync(file+".tmp",file);
    }
    const file = budget(state.original);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file + ".tmp",JSON.stringify({selection:state.selection,attempts:state.attempts,nextTryAt:state.nextTryAt}),{mode:0o600,flush:true});
    renameSync(file + ".tmp",file);
  }

  function persist(row:QbittorrentTorrent, entry:Journal) {
    const file = journal(row);
    mkdirSync(path.dirname(file), {recursive:true});
    for (const id of aliases(row)) {
      const index = aliasFile(id);
      const key = path.basename(file);
      if (existsSync(index) && readFileSync(index,"utf8") === key) continue;
      writeFileSync(index+".tmp",key,{mode:0o600,flush:true});
      renameSync(index+".tmp",index);
    }
    writeFileSync(file + ".tmp", JSON.stringify({...entry,infohash_v1:row.infohash_v1,infohash_v2:row.infohash_v2}), {mode:0o600,flush:true});
    renameSync(file + ".tmp",file);
  }

  function remember(row: QbittorrentTorrent, target?:DirectImportTarget, before?:DirectImportFileIds, files?:DirectImportFile[],selection?:string) {
    const sources = files?.flatMap(f => (f.episodeIds ?? (f.movieId ? [f.movieId] : [])).map(id =>
      [id,digest(f.path)] as [number,string]));
    const dispatch = randomUUID();
    persist(row,{dispatch,selection,metadata:metadata(row),ticket:boundTicket(row),recorded:now(),target,sources,
      before:before ? [...before].map(([id, old]) => [id, old ?? null]) : undefined});
    return dispatch;
  }

  // A new, independently approved request for the same transfer inherits
  // outstanding evidence, never a fresh dispatch. Only an unsent preparation
  // may be discarded. A timeout still needs the operator's history check.
  async function restoreJournal(row: QbittorrentTorrent): Promise<Journal | undefined> {
    if (!existsSync(journal(row))) {
      if (!existsSync(repair(row))) return;
      if (!awaitsDirectImport(row) || retryState(row).attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) return;
      if (!deps.queue || !stillAuthorized(row,await deps.queue(),false)) {
        throw new Error("repair authorization unavailable");
      }
      // Re-evaluate the prior target on every attempt, including a new
      // request after a failed preview. No dispatch has happened yet.
      const prior = priorRepair(row);
      if (!prior.completed || !prior.target) throw new Error("invalid repair record");
      renameSync(repair(row),journal(row));
    }
    const entry = JSON.parse(readFileSync(journal(row),"utf8")) as Journal;
    const ticket = boundTicket(row);
    if (entry.completed && entry.previewReplacement && entry.metadata === metadata(row) &&
        splitTags(row.tags).includes(DIRECT_IMPORTED_TAG)) {
      if (deps.queue && stillAuthorized(row,await deps.queue()) && approved(config.stateDir,row,true)) {
        await deps.removeTags(normalizeInfoHash(row.hash),[DIRECT_IMPORTED_TAG]);
      }
      throw new Error("refresh queue before replacement preview");
    }
    if (((entry.metadata !== metadata(row) && entry.ticket !== ticket) || (entry.completed && entry.previewReplacement)) && ticket &&
        compatible({...row,infohash_v1:entry.infohash_v1,infohash_v2:entry.infohash_v2},row) &&
        deps.queue && stillAuthorized(row,await deps.queue(),false) && approved(config.stateDir,row,true)) {
      if (!entry.target) {
        rmSync(journal(row));
        return restoreJournal(row);
      }
      const media = "churn-" + (entry.target.service === "radarr" ? "movie" : "series") + "-" + entry.target.arrId;
      const sameTarget = splitTags(row.tags).includes(media);
      if (entry.completed) {
        const replacement = parseMediaDownloadTag(row.tags);
        if (!replacement || (replacement.kind === "movie") !== (entry.target.service === "radarr")) {
          throw new Error("invalid replacement");
        }
        const files=await formerFiles(entry.target,!sameTarget);
        const wanted=targetIds(entry.target);
        const removed=!files;
        if (!sameTarget && !removed) {
          if (stillAuthorized(row,await deps.queue(),false)) {
            log("direct import: prior target still present for "+row.hash+"; verify the old mapping before retry-uncertain-import");
            await deps.addTags(normalizeInfoHash(row.hash),[DIRECT_IMPORT_FAILED_TAG]);
          }
          throw new Error("old target still present");
        }
        if (!files || wanted.some(id => files.get(id) === undefined) || entry.target.service === "sonarr") {
          // The next preview must independently identify the verified new
          // target before it can send a command.
          if (!stillAuthorized(row,await deps.queue(),false)) throw new Error("transfer changed");
          // Preserve the previous completion through preview failures and
          // restarts. Replacement commands may only fill absent files.
          renameSync(journal(row),repair(row));
          return;
        }
      }
      // Keep tracking the exact dispatched target, even if the replacement
      // refers to another title. A completion must then pass a new preview.
      persist(row,{...entry,ticket,metadata:metadata(row),previewReplacement:!entry.completed && (!sameTarget || entry.target.service === "sonarr")});
    }
    return readJournal(row);
  }

  function readJournal(row: QbittorrentTorrent): Journal | undefined {
    const file = journal(row);
    if (!existsSync(file)) return;
    const entry = JSON.parse(readFileSync(file,"utf8")) as Journal;
    if (entry.metadata !== metadata(row) || !compatible({...row, infohash_v1:entry.infohash_v1, infohash_v2:entry.infohash_v2}, row)) {
      throw new Error("transfer identity changed");
    }
    return entry;
  }

  // One scanner or operator at a time per state directory. SQLite's
  // OS-backed lock is released on process death. The separate journal
  // survives that crash and determines what the next scanner may do.
  function claim() {
    mkdirSync(config.stateDir,{recursive:true});
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(path.join(config.stateDir,"import-scan.sqlite"));
    try {
      db.exec("BEGIN IMMEDIATE");
      return db;
    } catch (error) {
      db.close();
      if ((error as {errcode?:number}).errcode === 5) return;
      throw error;
    }
  }

  async function poll(torrents: QbittorrentTorrent[]): Promise<void> {
    migrateLegacyImports(config.stateDir,torrents);
    torrents = queueEntries(torrents);
    if (!torrents.some(isImportedDirectDownload)) return;
    const guard = claim();
    if (!guard) return;
    try { await scan(torrents); } finally { guard.close(); }
  }

  async function scan(torrents: QbittorrentTorrent[]): Promise<void> {

    let starts = 0;
    for (const torrent of torrents) {
      const hash = normalizeInfoHash(torrent.hash ?? torrent.infohash_v1);
      if (!hash || !isImportedDirectDownload(torrent)) {
        continue;
      }

      const media = parseMediaDownloadTag(torrent.tags);
      if (!media || torrent.category !== (media.kind === "movie" ? "churn-movies" : "churn-tv")) continue;
      if (!approved(config.stateDir,torrent)) continue;
      let state: ImportState;
      try {
        state = retryState(torrent);
        const entry = await restoreJournal(torrent);
        // Re-grabbing the same hash must not forget an unknown legacy
        // dispatch. Require the checked retry path to bind a new selection.
        if (!entry && !state.selection && unresolved(torrent)) {
          if(!splitTags(torrent.tags).some(t=>t===DIRECT_IMPORTED_TAG||t===DIRECT_IMPORT_FAILED_TAG))
            await giveUp(hash,torrent,torrent.name ?? hash,"check pre-upgrade import history before retry");
          continue;
        }
        if (entry && (entry.infohash_v1 !== torrent.infohash_v1 || entry.infohash_v2 !== torrent.infohash_v2)) {
          persist(torrent,entry);
        }
        if (entry?.completed) {
          if (entry.previewReplacement || entry.target?.arrId !== media.arrId ||
              entry.target.service !== (media.kind === "movie" ? "radarr" : "sonarr")) continue;
          if (splitTags(torrent.tags).includes(DIRECT_IMPORT_FAILED_TAG) && deps.queue) {
            const rows = await deps.queue();
            const stripped = stripFailure(rows);
            if (stillAuthorized(torrent,stripped) || stillAuthorized(torrent,stripped,false)) {
              await deps.removeTags(hash,[DIRECT_IMPORT_FAILED_TAG]);
            }
            continue;
          }
          if (!splitTags(torrent.tags).includes(DIRECT_IMPORTED_TAG) && deps.queue &&
              stillAuthorized(torrent,await deps.queue(),false)) {
            await deps.addTags(hash,[DIRECT_IMPORTED_TAG]);
          }
          continue;
        }
        if (entry?.command && entry.target && entry.before) {
          const tracking = state;
          tracking.running = {dispatch:entry.dispatch,original:torrent,service:entry.target.service,
            commandId:entry.command.id,startedAt:entry.command.startedAt,target:entry.target,
            before:new Map(entry.before.map(([id,old]) => [id,old ?? undefined]))};
          await follow(hash,torrent,tracking);
          continue;
        }
        if (entry) {
          if (entry.acceptedUntil && now() < entry.acceptedUntil) continue;
          if (entry.target && entry.before) await retryStatus(hash, torrent);
          else if (splitTags(torrent.tags).includes(DIRECT_IMPORT_FAILED_TAG)) {
            const rows = await deps.queue!();
            const withoutFailure = stripFailure(rows);
            if (stillAuthorized(torrent,withoutFailure,false) && queueEntries(rows).some(t =>
                compatible(torrent,t) && splitTags(t.tags).includes(DIRECT_IMPORT_FAILED_TAG))) rmSync(journal(torrent));
          } else await untag(hash, torrent);
          continue;
        }
      } catch {
        log("direct import: cannot verify the outstanding import for " + hash);
        continue;
      }
      if (state.attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) {
        if (splitTags(torrent.tags).includes(DIRECT_IMPORT_FAILED_TAG)) continue;
        await giveUp(hash, state.original, torrent.name ?? hash, "retry limit reached");
        continue;
      }
      if (!awaitsDirectImport(torrent) || starts >= STARTS_PER_POLL) {
        continue;
      }
      if (now() < state.nextTryAt) {
        continue;
      }
      if (await start(hash, torrent, state)) {
        starts += 1;
      }
    }
  }

  async function selectedNames(hash:string) {
    return (await deps.fileNames(hash)).filter(name => name && !path.posix.isAbsolute(name)
      && !name.split("/").some(part => !part || part === "." || part === ".."));
  }

  /** Returns true when an import was sent to the arr. */
  const unresolved = (row:QbittorrentTorrent) => !existsSync(repair(row)) && legacyOutstanding(config.stateDir,row);
  async function idle(service:ArrServiceId) {
    const commands=await deps.commands?.(service);
    return Array.isArray(commands) && commands.every(c=>c.name && (!c.name.toLowerCase().includes("manualimport") ||
      ["completed","failed","aborted","cancelled"].includes(c.status?.toLowerCase() ?? "")));
  }
  const boundary = (saved:Journal) => Math.floor(saved.recorded/1000)*1000;
  function retryable(row:QbittorrentTorrent,files:DirectImportFileIds,selection:string) {
    return [...files.values()].every(id=>id===undefined) || evidence(row).some(e=>
      e.definitive && e.selection===selection && e.before?.length===files.size &&
      e.before.every(([id,v])=>files.has(id)&&files.get(id)===(v??undefined)));
  }
  async function clearPrior(row:QbittorrentTorrent,saved:Journal) {
    if (!saved.target || !saved.before || !deps.history) return false;
    const history = await deps.history(saved.target.service,new Date(boundary(saved)).toISOString());
    if (conflicts(row,saved,history)) return false;
    const files = await deps.fileIds(saved.target);
    return files.size === saved.before.length && saved.before.every(([id,old]) =>
      (old === null || saved.definitive) && files.has(id) && files.get(id) === (old ?? undefined));
  }
  async function clearHistory(row:QbittorrentTorrent,{service,arrId,episodeIds}:DirectImportTarget,allowed:Set<string>) {
        const prior=evidence(row);
        for (const old of prior) if (!await clearPrior(row,old)) return false;
        const history = await deps.history?.(service,new Date(prior.length ? boundary(prior[0]!) : 0).toISOString());
        if (!Array.isArray(history) || history.some(h => aliases(row).includes(normalizeInfoHash(h.downloadId)) ||
            (h.data?.droppedPath && allowed.has(h.data.droppedPath)) ||
            ((!h.downloadId || !h.data?.droppedPath) && (service === "radarr" ? !h.movieId || h.movieId === arrId :
              !h.episodeId || episodeIds.includes(h.episodeId))))) return false;
    return true;
  }

  async function start(
    hash: string,
    torrent: QbittorrentTorrent,
    state: ImportState,
  ): Promise<boolean> {
    const name = torrent.name?.trim() || hash;
    const link = parseMediaDownloadTag(torrent.tags);
    const folder = torrent.content_path;
    if (!link || !folder) {
      await giveUp(hash, torrent, name, "it has no media link or content path");
      return false;
    }
    const save = torrent.save_path;
    const relative = save ? path.posix.relative(save, folder) : undefined;
    if (!save || !path.posix.isAbsolute(save) || !path.posix.isAbsolute(folder) ||
        folder.split("/").includes("..") || save.split("/").includes("..") ||
        path.posix.resolve(save) === "/" || relative === undefined || relative === ".." || relative.startsWith("../")) {
      await giveUp(hash, torrent, name, "content path is not a distinct download inside the save folder");
      return false;
    }
    const service: ArrServiceId = link.kind === "movie" ? "radarr" : "sonarr";
    if (!config.services[service].apiKey) {
      return false;
    }

    let files: DirectImportFile[];
    let allowed: Set<string>;
    try {
      const names = await selectedNames(hash);
      allowed = new Set(names.map(name => path.posix.join(save, name)));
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
    let preparation: string;
    let dispatch: string;
    let old:DirectImportTarget|undefined;
    let before: DirectImportFileIds;
    try {
      before = await deps.fileIds(target);
      const baseline = service === "radarr" ? [target.arrId] : target.episodeIds;
      if (!baseline.length || baseline.length !== before.size || baseline.some(id => !before.has(id))) {
        throw new Error("incomplete file IDs for selected targets");
      }
      if (existsSync(repair(torrent))) {
        const ids = (file:DirectImportFile) => file.episodeIds ?? (file.movieId ? [file.movieId] : []);
        const prior = priorRepair(torrent);
        if (!prior.completed || !prior.target) throw new Error("invalid repair evidence");
        const same = prior.target.arrId === target.arrId && prior.target.service === target.service;
        if(!same) old=prior.target;
        const originalIds = targetIds(prior.target);
        const previewIds = service === "radarr" ? [link.arrId] : target.episodeIds;
        const required = [...new Set([...(same ? originalIds : []), ...previewIds])];
        const known = await deps.fileIds({...target,episodeIds:service === "sonarr" ? required : []});
        const missing = required.filter(id => known.has(id) && known.get(id) === undefined);
        if (!required.length || required.some(id => !known.has(id))) throw new Error("unknown repair target");
        if (same && !missing.length && originalIds.every(id => known.get(id) !== undefined) &&
            required.length && required.every(id => known.get(id) !== undefined)) {
          if (!deps.queue || !stillAuthorized(torrent,await deps.queue(),false)) return false;
          persist(torrent,{...prior,previewReplacement:false,metadata:metadata(torrent),ticket:boundTicket(torrent),
            target:{...target,episodeIds:[...new Set([...prior.target.episodeIds,...target.episodeIds])]}});
          rmSync(repair(torrent));
          return false;
        }
        files = files.filter(file => ids(file).length && ids(file).every(id =>
          missing.includes(id) && before.has(id) && before.get(id) === undefined));
        const selected = new Set(files.flatMap(ids));
        if (!files.length || missing.some(id => !selected.has(id))) {
          await fail(hash,name,state,"cannot restore missing episodes without replacing existing files");
          return false;
        }
        target.episodeIds = target.episodeIds.filter(id => selected.has(id));
        before = new Map([...before].filter(([id]) => selected.has(id)));
      }
      if (state.selection && (state.selection !== selectionKey(allowed,files) ||
          !retryable(torrent,before,state.selection))) {
        await giveUp(hash,torrent,name,"authorized selection changed");
        return false;
      }
      if (!deps.queue) return false;
      const verified = await deps.queue();
      if (!stillAuthorized(torrent,verified,false)) return false;
      const verifiedRow = {...findRow(verified,hash)!};
      // An alias first seen during preview may resolve to another
      // outstanding dispatch. Never overwrite it with a new preparation.
      if (retryState(verifiedRow).selection !== state.selection || existsSync(journal(verifiedRow)) || repair(verifiedRow) !== repair(torrent)) return false;
      if (!state.selection && unresolved(verifiedRow)) return false;
      torrent = verifiedRow;
      state.original = torrent;
      if (!approved(config.stateDir,torrent,true)) return false;
      // Tag first: if churn stops between sending the import and tagging it,
      // the next start must not send the same import again.
      preparation = remember(torrent);
      await deps.addTags(hash, [DIRECT_IMPORTED_TAG]);
    } catch (error) {
      await fail(hash, name, state, `could not prepare the import: ${errorMessage(error)}`);
      return false;
    }

    let command: ServarrCommand;
    try {
      const selected = new Set((await selectedNames(hash)).map(name => path.posix.join(save,name)));
      const rows = await deps.queue();
      if (!stillAuthorized(torrent, rows)) {
        if (stillAuthorized(torrent, rows, false)) {
          rmSync(journal(torrent));
          await fail(hash, name, state, "the downloader did not save the import marker");
        }
        return false;
      }
      torrent = {...findRow(rows,hash)!};
      state.original = torrent;
      const intent = readJournal(torrent);
      if (!intent || intent.dispatch !== preparation || intent.target) return false;
      persist(torrent,intent);
      if (selected.size !== allowed.size || [...allowed].some(file => !selected.has(file))) {
        await fail(hash,name,state,"selection changed",true);
        return false;
      }
      if (retryState(torrent).selection !== state.selection || (!state.selection && unresolved(torrent))) {
        await untag(hash,torrent);
        return false;
      }
      if (state.selection) {
        if (!await clearHistory(torrent,target,allowed)) {
          await untag(hash,torrent);
          await giveUp(hash,torrent,name,"conflicting import evidence");
          return false;
        }
        if (!await idle(service)) {
          await fail(hash,name,state,"another import is active",true);
          return false;
        }
      }
      if (state.selection || existsSync(repair(torrent))) {
        if(old && await formerFiles(old)) throw Error("prior target changed");
        const current = await deps.fileIds(target);
        if ([...before.keys()].some(id => !current.has(id) || current.get(id) !== before.get(id))) {
          await untag(hash,torrent);
          await giveUp(hash,torrent,name,"target changed");
          return false;
        }
      }
      const latest = new Set((await selectedNames(hash)).map(name => path.posix.join(save,name)));
      if (latest.size !== allowed.size || [...allowed].some(file => !latest.has(file))) {
        await fail(hash,name,state,"selection changed",true);
        return false;
      }
      const final = await deps.queue();
      if (!stillAuthorized(torrent,final)) return false;
      const last = findRow(final,hash)!;
      if (state.selection && aliases(last).some(id=>!aliases(torrent).includes(id))) {
        await untag(hash,last);
        return false;
      }
      torrent = {...last};
      if (!approved(config.stateDir,torrent,true) || readJournal(torrent)?.dispatch !== preparation ||
          retryState(torrent).selection !== state.selection || (!state.selection && unresolved(torrent))) return false;
      state.original = torrent;
      dispatch = remember(torrent, target, before, files,selectionKey(allowed,files));
    } catch {
      await fail(hash,name,state,"verification unavailable",true);
      return false;
    }
    try {
      command = await deps.start(service, files.map(file => ({...file,downloadId:hash})));
    } catch (error) {
      const rejected = error instanceof UpstreamError && (error.kind === "unauthorized" || (error.kind === "http" &&
          [400, 401, 403, 404, 405, 413, 415, 422].includes(error.status ?? 0)));
      if (!rejected) {
        // A lost response can hide an accepted command. Keep the marker.
        // Normal import history will trigger indexing if it succeeded.
        await reconcileUncertain(hash, torrent);
        return true;
      }
      await fail(hash, name, state, `${service} refused the import: ${errorMessage(error)}`,true);
      return true;
    }
    if (typeof command.id !== "number") {
      const saved = readJournal(torrent);
      if (saved) persist(torrent,{...saved,acceptedUntil:now()+timeoutMs});
      // Accepted without an id to follow. The import history still triggers the
      // Jellyfin scan, so leave it tagged as imported.
      log(`direct import: sent ${name} to ${service}`);
      return true;
    }
    const startedAt = now();
    const record = readJournal(torrent);
    if (!record || record.dispatch !== dispatch) return true;
    persist(torrent,{...record,command:{id:command.id,startedAt}});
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

  async function reconcileUncertain(hash: string, original: QbittorrentTorrent): Promise<void> {
    // Keep the pre-dispatch evidence, including its original timestamp.
    const record = readJournal(original);
    if (record?.command) persist(original,{...record,command:undefined});
    await retryStatus(hash, original);
  }

  async function retryStatus(hash: string, original: QbittorrentTorrent) {
    try {
      const saved = readJournal(original);
      if (!saved?.before || !saved.target) return;
      const before: DirectImportFileIds = new Map(saved.before.map(([id, old]) => [id, old ?? undefined]));
      const after = await deps.fileIds(saved.target).catch(() => undefined);
      if (!deps.queue) return;
      const marked = (rows:QbittorrentTorrent[]) => queueEntries(rows).some(t =>
        compatible(original,t) && splitTags(t.tags).includes(DIRECT_IMPORT_FAILED_TAG));
      let rows = await deps.queue();
      const stripped = () => stripFailure(rows);
      if (stillAuthorized(original, stripped(), false)) {
        // Dispatch was journalled. Restore its protective marker first.
        await deps.addTags(hash,[DIRECT_IMPORTED_TAG]);
        rows = await deps.queue();
      }
      if (!stillAuthorized(original, stripped())) return;
      const target = saved.target;
      const ids = [hash,original.infohash_v1,original.infohash_v2].map(normalizeInfoHash).filter(id => id && !/^0+$/.test(id));
      // Servarr can truncate event dates to whole seconds.
      const since = Math.floor(saved.recorded / 1000) * 1000;
      const history = after && (importLanded(before, after) || (after.size === before.size && before.size > 0 &&
        [...before].every(([id,old]) => after.get(id) !== undefined && (after.get(id) === -1 || after.get(id) !== old)))) && deps.history
        ? await deps.history(target.service,new Date(since).toISOString()).catch(() => []) : [];
      const landed = history.filter(h => h.eventType === "downloadFolderImported" &&
        Date.parse(h.date ?? "") >= since && (!h.downloadId || ids.includes(normalizeInfoHash(h.downloadId))) &&
          (h.data?.droppedPath == null ? !!h.downloadId : typeof h.data.droppedPath === "string" && saved.sources?.some(([id,source]) =>
              id === (target.service === "radarr" ? h.movieId : h.episodeId) && source === digest(h.data!.droppedPath!))));
      const matches = target.service === "radarr" ? landed.some(h => h.movieId === target.arrId) :
        target.episodeIds.length > 0 && target.episodeIds.every(id => landed.some(h =>
          h.seriesId === target.arrId && h.episodeId === id));
      rows = await deps.queue();
      if (!stillAuthorized(original, stripped())) return;
      if (matches) {
        if (marked(rows)) {
          await deps.removeTags(hash,[DIRECT_IMPORT_FAILED_TAG]);
          if (!stillAuthorized(original,await deps.queue())) return;
        }
        let completedTarget = target;
        if (existsSync(repair(original))) {
          const prior = priorRepair(original);
          if (!prior.completed || !prior.target) throw new Error("invalid repair record");
          if (target.service === "sonarr" && prior.target.service === target.service && prior.target.arrId === target.arrId) {
            completedTarget = {...target,episodeIds:[...new Set([...prior.target.episodeIds,...target.episodeIds])]};
            const combined = await deps.fileIds(completedTarget);
            if (completedTarget.episodeIds.some(id => combined.get(id) === undefined)) {
              if (stillAuthorized(original,await deps.queue())) await deps.addTags(hash,[DIRECT_IMPORT_FAILED_TAG]);
              return;
            }
          }
        }
        rows = await deps.queue();
        if (!stillAuthorized(original,rows)) return;
        const final=findRow(rows,hash)!;
        if (!approved(config.stateDir,final,true) || readJournal(final)?.dispatch!==saved.dispatch) return;
        persist(final,{...saved,target:completedTarget,command:undefined,completed:true});
        rmSync(repair(original),{force:true});
        rmSync(checked(original)+".prior",{force:true});
        rmSync(checked(original),{force:true});
        rmSync(budget(original),{force:true});
        log(`direct import: ${original.name ?? hash} is in the library`);
        return;
      }
      if (!marked(rows) && stillAuthorized(original, rows)) {
        log("direct import: status uncertain, check import history for " + (original.name ?? hash));
        if(!boundTicket(original) && retryState(original).attempts>=DIRECT_IMPORT_MAX_ATTEMPTS)
        writeFileSync(failureReceipt(config.stateDir,original),"failed",{flush:true});
      await deps.addTags(hash, [DIRECT_IMPORT_FAILED_TAG]);
        rows = await deps.queue();
      }
      // Keep checking for late success even after the warning is visible.
    } catch { log("direct import: status reconciliation pending for " + hash); }
  }

  function conflicts(row:QbittorrentTorrent, saved:Journal, history:ServarrHistoryRecord[]) {
    const target = saved.target;
    if (!target || !Array.isArray(history)) return true;
    return history.some(h => aliases(row).includes(normalizeInfoHash(h.downloadId)) ||
      (typeof h.data?.droppedPath === "string" && saved.sources?.some(([,source]) => source === digest(h.data!.droppedPath!))) ||
      (target.service === "radarr" ? !h.movieId || h.movieId === target.arrId :
        !h.seriesId || target.episodeIds.includes(h.episodeId ?? -1) || (h.seriesId === target.arrId && !h.episodeId)));
  }

  async function follow(hash: string, torrent: QbittorrentTorrent, state: ImportState): Promise<void> {
    const running = state.running;
    if (!running) {
      return;
    }
    const name = torrent.name?.trim() || hash;
    const reconcile = async () => {
      if (now() - running.startedAt < timeoutMs) return;
      await reconcileUncertain(hash, running.original);
    };
    let command: ServarrCommand;
    try {
      command = await deps.command(running.service, running.commandId);
    } catch {
      // The arr may be restarting; its queue keeps the command.
      return reconcile();
    }

    const status = (command.status ?? "").toLowerCase();
    if (["completed", "failed", "aborted", "cancelled", "orphaned"].includes(status)) {
      const after = await deps.fileIds(running.target).catch(() => undefined);
      if (!after) return reconcile();
      // A failed command can still have copied some members of a pack.
      if (!after.size || [...after.values(),...running.before.values()].some(id => id !== undefined && id <= 0) || after.size !== running.before.size || [...running.before].some(([id,old]) =>
          !after.has(id) || after.get(id) !== old)) {
        await reconcileUncertain(hash,running.original);
        return;
      }
      const saved = readJournal(running.original);
      const members = command.body?.files;
      const expected = new Set(saved?.sources?.map(([,source])=>source));
      if (!Array.isArray(members) || !expected.size || members.length !== expected.size ||
          new Set(members.map(file=>file.path)).size !== expected.size || command.id !== running.commandId || command.name?.toLowerCase() !== "manualimport" ||
          !command.queued || !(Math.abs(Date.parse(command.queued)-running.startedAt) <= 60000) ||
          members.some(file => {
            if (typeof file.path !== "string" || typeof file.downloadId !== "string" ||
                !aliases(running.original).includes(normalizeInfoHash(file.downloadId))) return true;
            const source = digest(file.path);
            const ids = saved?.sources?.filter(([,path])=>path === source).map(([id])=>id);
            if (!ids?.length) return true;
            if (running.service === "radarr") return file.movieId !== running.target.arrId || !ids.includes(file.movieId);
            return file.seriesId !== running.target.arrId || !Array.isArray(file.episodeIds) ||
              file.episodeIds.length !== ids.length || ids.some(id=>!file.episodeIds!.includes(id));
          })) {
        await reconcileUncertain(hash,running.original);
        return;
      }
      const history = saved && await deps.history?.(running.service,
        new Date(Math.floor(saved.recorded/1000)*1000).toISOString()).catch(() => undefined);
      if (!saved || !history || conflicts(running.original,saved,history)) {
        await reconcileUncertain(hash,running.original);
        return;
      }
      keepEvidence(running.original,{...saved,definitive:true});
      state.selection=saved.selection;
      state.running = undefined;
      await fail(hash, name, state, status === "completed" ? running.service + " finished without importing it"
        : running.service + " import " + status + (command.message ? ": " + command.message : ""),true);
      return;
    }
    await reconcile();
  }

  async function fail(hash: string, name: string, state: ImportState, reason: string, rollback = false): Promise<void> {
    state.attempts += 1;
    state.nextTryAt = now() + retryMs;
    saveBudget(state);
    if (rollback) await untag(hash,state.original);
    if (state.attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) {
      await giveUp(hash, state.original, name, reason);
      return;
    }
    log(`direct import: ${name} failed (attempt ${state.attempts}): ${reason}`);
  }

  async function giveUp(hash: string, original: QbittorrentTorrent, name: string, reason: string): Promise<void> {
    log(`direct import: giving up on ${name}: ${reason}`);
    try {
      if (!deps.queue || !stillAuthorized(original, await deps.queue(), false)) return;
      if(!boundTicket(original) && retryState(original).attempts>=DIRECT_IMPORT_MAX_ATTEMPTS)
        writeFileSync(failureReceipt(config.stateDir,original),"failed",{flush:true});
      await deps.addTags(hash, [DIRECT_IMPORT_FAILED_TAG]);
      const updated = await deps.queue();
      if (queueEntries(updated).some(row => compatible(original,row) && splitTags(row.tags).includes(DIRECT_IMPORT_FAILED_TAG))) {
        const record = readJournal(original);
        if (record && !record.target) rmSync(journal(original));
      }
    } catch {
      // Keep the state; the next poll tries to tag it again.
    }
  }

  async function untag(hash: string, original: QbittorrentTorrent): Promise<void> {
    try {
      remember(original);
      if (!deps.queue) return;
      let rows = await deps.queue();
      if (stillAuthorized(original, rows)) {
        await deps.removeTags(hash, [DIRECT_IMPORTED_TAG]);
        rows = await deps.queue();
      }
      if (stillAuthorized(original, rows, false)) rmSync(journal(original), {force:true});
    } catch {
      log("direct import: rollback pending until the transfer can be verified");
    }
  }

  // Operator only, while the regular scanner is stopped. Require a fresh
  // independent history check and no live manual import before retrying.
  async function authorizeRetry(hash:string, media:string) {
    const guard = claim();
    if (!guard) throw new Error("Scanner busy. No retry authorized.");
    try { await checkRetry(hash,media); } finally { guard.close(); }
  }

  async function checkRetry(hash:string, media:string) {
    const refuse = () => new Error("Import outcome is not clear. No retry authorized.");
    if (!deps.queue || !deps.history || !deps.commands || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw refuse();
    const rows = await deps.queue();
    const row = findRow(rows,hash);

    const sent = row && splitTags(row.tags).includes(DIRECT_IMPORTED_TAG) &&
      !boundTicket(row) && legacyOutstanding(config.stateDir,row) && !existsSync(journal(row));
    if (!row || (!sent && !splitTags(row.tags).includes(DIRECT_IMPORT_FAILED_TAG)) ||
        !splitTags(row.tags).includes(media) || !approved(config.stateDir,row)) throw refuse();
    const link = parseMediaDownloadTag(row.tags);
    if (!link || media !== "churn-" + link.kind + "-" + link.arrId) throw refuse();
    // A different target cannot inherit an earlier completion. Recheck it
    // independently, keeping the original journal for the next preview.
    if (existsSync(journal(row)) && boundTicket(row)) {
      const prior = JSON.parse(readFileSync(journal(row),"utf8")) as Journal;
      const old = prior.target;
      if (prior.completed && old && (prior.previewReplacement || prior.ticket !== boundTicket(row)) &&
          old.arrId !== link.arrId && old.service === (link.kind === "movie" ? "radarr" : "sonarr")) {
        if (!compatible({...row,infohash_v1:prior.infohash_v1,infohash_v2:prior.infohash_v2},row) ||
            !stillAuthorized(row,stripFailure(rows),false)) throw refuse();
        if(await formerFiles(old)) throw refuse();
        const latest = await deps.queue();
        if (!stillAuthorized(row,stripFailure(latest),false) ||
            !queueEntries(latest).some(t => transferKey(t) === transferKey(row) && splitTags(t.tags).includes(DIRECT_IMPORT_FAILED_TAG))) throw refuse();
        await deps.removeTags(hash,[DIRECT_IMPORT_FAILED_TAG]);
        if (!stillAuthorized(row,await deps.queue(),false)) throw refuse();
        return;
      }
    }
    const checkedSelection = async () => {
      if (!deps.history) throw refuse();
      const root = row.save_path, content = row.content_path;
      if (!root || !content || !path.posix.isAbsolute(root) || path.posix.resolve(root) === "/" ||
          !path.posix.isAbsolute(content) || content.split("/").includes("..") ||
          (content !== root && !content.startsWith(path.posix.resolve(root)+"/"))) throw refuse();
        // A legacy timeout may have imported files despite the failure tag.
        // Independently preview the current selection and require all of its
        // targets to be known, absent, and free of matching import history.
        const service = link.kind === "movie" ? "radarr" : "sonarr";
        const names = await selectedNames(hash);
        const allowed = new Set(names.map(name => path.posix.join(root,name)));
        const single = names.length === 1 && (content === root || allowed.has(content));
        const preview = await previewFor(service,single ? path.posix.join(root,names[0]!) : content,single);
        const selected = importableFiles(preview.filter(f => f.path && allowed.has(f.path)),link.kind,link.arrId);
        const episodeIds = [...new Set(selected.flatMap(f => f.episodeIds ?? []))];
        const required = link.kind === "movie" ? [link.arrId] : episodeIds;
        if (!selected.length || !required.length) throw refuse();
        const selection = selectionKey(allowed,selected);
        const files = await deps.fileIds({service,arrId:link.arrId,episodeIds});
        if (required.some(id => !files.has(id)) || !retryable(row,files,selection)) throw refuse();
        if (!await clearHistory(row,{service,arrId:link.arrId,episodeIds},allowed)) throw refuse();
      return selection;
    };
    const saved = readJournal(row);
    if (!saved) {
      // A definitive failure has no possible outstanding dispatch. Clear
      // the budget only after verifying removal of the warning on this row.
      if (!stillAuthorized(row,stripFailure(rows),!!sent)) throw refuse();
      // Legacy failures and early path errors predate the retry counter.
      // Require an explicit operator request and a verified idle queue.
      if (!await idle(link.kind === "movie" ? "radarr" : "sonarr")) throw refuse();
      let selection:string|undefined;
      if (sent || !existsSync(budget(row)) || retryState(row).selection || unresolved(row)) {
        selection = await checkedSelection();
      }
      const latest = await deps.queue();
      if (!stillAuthorized(row,stripFailure(latest),!!sent) ||
          !queueEntries(latest).some(t => compatible(row,t) && splitTags(t.tags).includes(sent ? DIRECT_IMPORTED_TAG : DIRECT_IMPORT_FAILED_TAG))) throw refuse();
      if (selection) saveBudget({original:row,selection,attempts:0,nextTryAt:0});
      if (selection) recordLegacyRetry(config.stateDir,row);
      await deps.removeTags(hash,sent ? [DIRECT_IMPORT_FAILED_TAG,DIRECT_IMPORTED_TAG] : [DIRECT_IMPORT_FAILED_TAG]);
      if (!stillAuthorized(row,await deps.queue(),false) || existsSync(journal(row))) throw refuse();
      rmSync(failureReceipt(config.stateDir,row),{force:true});
      if (!selection) rmSync(budget(row),{force:true});
      return;
    }
    if (!stillAuthorized(row,stripFailure(rows))) throw refuse();
    if (saved?.completed || saved?.command || !saved?.target || !saved.before?.length || !Number.isFinite(saved.recorded) ||
        now() - saved.recorded < timeoutMs || (saved.acceptedUntil ?? 0) > now()) throw refuse();
    const target = saved.target;
    if (!saved.previewReplacement && media !== "churn-" + (target.service === "radarr" ? "movie" : "series") + "-" + target.arrId) throw refuse();
    if (!saved.selection || saved.before.some(([,old])=>old !== null)) throw refuse();
    if (!await idle(target.service)) throw refuse();
    if (!await clearPrior(row,saved)) throw refuse();
    const switched = target.arrId !== link.arrId || target.service !== (link.kind === "movie" ? "radarr" : "sonarr");
    if (switched && target.service !== (link.kind === "movie" ? "radarr" : "sonarr")) throw refuse();
    const selection = switched ? await checkedSelection() : saved.selection;
    const latest = await deps.queue();
    if (!stillAuthorized(row,stripFailure(latest)) ||
        !queueEntries(latest).some(t => transferKey(t) === transferKey(row) && splitTags(t.tags).includes(DIRECT_IMPORT_FAILED_TAG))) throw refuse();
    await deps.removeTags(hash,[DIRECT_IMPORT_FAILED_TAG]);
    if (!stillAuthorized(row,await deps.queue())) throw refuse();
    keepEvidence(row,saved);
    saveBudget({original:row,attempts:0,nextTryAt:0,selection});
    // The dispatch journal remains authoritative until both tag removals
    // are confirmed. Any interruption before unlink restores the warning.
    await deps.removeTags(hash,[DIRECT_IMPORTED_TAG]);
    if (!stillAuthorized(row,await deps.queue(),false)) throw refuse();
    rmSync(journal(row));
  }

  return { poll, authorizeRetry };
}

export function completedNames(files: QbittorrentTorrentFile[]): string[] {
  return files.filter(file => typeof file.priority === "number" && file.priority > 0 && file.progress === 1)
    .map(file => file.name ?? "");
}

function defaultDeps(config: AppConfig): DirectImporterDeps {
  const arr = (service: ArrServiceId) =>
    createArrClient(service, config.services[service], Math.max(config.requestTimeoutMs, 10_000));
  const qbittorrent = () => createQbittorrentClient(config.qbittorrent, config.requestTimeoutMs);
  return {
    commands: service => arr(service).getCommands(),
    history: (service,since) => arr(service).getImportsSince(since),
    queue: () => qbittorrent().getTorrents(),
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
    fileIds: async (target) => {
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
    },
    addTags: (hash, tags) => qbittorrent().addTags([hash], tags),
    removeTags: (hash, tags) => qbittorrent().removeTags([hash], tags),
  };
}
