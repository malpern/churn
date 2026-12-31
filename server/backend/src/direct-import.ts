import { ApiError, UpstreamError } from "./errors.js";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { mapUntil } from "./concurrency.js";
import type { AppConfig } from "./config.js";
import {
  DIRECT_PENDING_TAG as PENDING,
  DIRECT_IMPORTED_TAG as SENT,
  DIRECT_IMPORT_FAILED_TAG as FAILED,
  requestTickets,
  returnSpace,
  addedAt,
  isDirectDownloadTorrent,
  ownerTagMatches,
  parseMediaDownloadTag,
} from "./direct-grab.js";
import {
  withGrants,
  hasImportMarker,
  markUncertain,
  canRecoverLegacy,
  failureReceipt,
  legacyOutstanding,
  recordLegacyRetry,
  snapshot,
  validImportPermission,
  stillAuthorized as authorized,
  approved,
  importMetadata,
  boundTicket,
} from "./import-permission.js";
import { copyOf, downloadHolds, hasHolds, type ImportEvidence } from "./download-holds.js";
import { isCompletedTorrent } from "./download-import.js";
import {
  createQbittorrentClient,
  normalizeInfoHash,
  type QbittorrentTorrent,
  type QbittorrentTorrent as Torrent,
  type QbittorrentTorrentFile,
} from "./upstream/qbittorrent.js";
import {
  createArrClient,
  libraryFileId,
  type ArrServiceId,
  type ServarrCommand, type ServarrHistoryRecord,
  type ServarrManualImportItem,
} from "./upstream/servarr.js";
import { claim, importRecords } from "./import-records.js";
import { queueEntries, splitTags } from "./transfer-identity.js";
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
  root?():Promise<string>;
  queue?(): Promise<Torrent[]>;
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
	snapshot?(all:Torrent[]):Promise<void>;
	poll(torrents: Torrent[]): Promise<void>;
}

function transferKey(row: Torrent): string {
	const clean=(p?:string)=>typeof p==="string"&&p.startsWith("/")&&!p.split("/").includes("..")?path.posix.resolve(p):p;
	return createHash("sha256").update(JSON.stringify([
		normalizeInfoHash(row.hash), normalizeInfoHash(row.infohash_v1), normalizeInfoHash(row.infohash_v2), row.category,clean(row.save_path),clean(row.content_path),importMetadata(row),
	])).digest("hex");
}

function compatible(original: Torrent, current: Torrent): boolean {
	const sameBase = transferKey(original) === transferKey({...current,
		infohash_v1:original.infohash_v1, infohash_v2:original.infohash_v2});
	return sameBase && (["infohash_v1","infohash_v2"] as const).every(key => {
		const id = normalizeInfoHash(original[key]);
		return !id || /^0+$/.test(id) || id === normalizeInfoHash(current[key]);
	}) && validImportPermission(current);
}

interface ImportState {
  selection?: string;
  original: Torrent;
  attempts: number;
  nextTryAt: number;
  running?: {
    original: Torrent;
    service: ArrServiceId;
    dispatch: string;
    commandId: number;
    startedAt: number;
    target: DirectImportTarget;
    before: DirectImportFileIds;
  };
}

/** True for a direct download that churn imports itself (see DIRECT_IMPORT_TAG). */
export function isImportedDirectDownload(torrent: Torrent): boolean {
  return isDirectDownloadTorrent(torrent) && hasImportMarker(torrent);
}

/** A finished direct download whose import has not been sent or has not given up. */
export function awaitsDirectImport(torrent: Torrent): boolean {
  if (!isImportedDirectDownload(torrent) || !isCompletedTorrent(torrent)) {
    return false;
  }
  const tags = splitTags(torrent.tags);
  return validImportPermission(torrent) && !tags.some(tag => tag.startsWith("churn-request-")) && !tags.includes(PENDING) && !tags.includes(SENT) && !tags.includes(FAILED);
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
    if (!before.has(id) || fileId === undefined || fileId <= 0 || before.get(id) === -1 || fileId === before.get(id)) {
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
    const sent = torrent.tags.split(",").some((tag) => tag.trim() === SENT);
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
): DirectImporter & {recheck(row:Torrent):boolean;authorizeRetry(hash:string,media:string):Promise<void>} {
  const deps: DirectImporterDeps = { ...defaultDeps(config), ...options.deps };
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? DEFAULT_IMPORT_RETRY_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS;
  const log = options.log ?? (() => undefined);


	// Only pre-dispatch or definitively failed attempts can be undone.
	// Journal intent before queue changes. Omit paths and credentials.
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
		reviewAt?:number;
		delay?:number;
		target?: DirectImportTarget;
		definitive?:boolean;
		/** The arr is done with it, whatever it brought in. */
		finished?:boolean;
		before?: [number,number|null][];
		sources?: [number,string][];
	}
	const dir=config.stateDir;
	const {records,aliases,digest,aliasFile,recordId,journal}=importRecords(dir);
	const metadata = (row:Torrent) => transferKey({...row,infohash_v1:undefined,infohash_v2:undefined});

	// Retry budgets survive preparation rollback and restart.
	const repair = (row:Torrent) => path.join(records,"repair-" + recordId(row));
	async function formerFiles(t:DirectImportTarget, switched=true) {
		const files=await deps.fileIds(t).catch(e=>{
			if(switched && e instanceof UpstreamError && e.status===404) return null;
			throw e;
		});
		const ids=targetIds(t);
		// Sonarr answers with no episodes for a series that is gone.
		if(switched && !files?.size) return null;
		if(!ids.length || files && ids.some(id=>!files.has(id))) throw Error("missing target");
		return files && ids.some(id=>files.get(id)!==undefined) ? files : null;
	}
	const targetIds = (t:DirectImportTarget) => t.service==="radarr"?[t.arrId]:t.episodeIds;
	const readRecord = (file:string):Journal => JSON.parse(readFileSync(file,"utf8"));
	const budget = (row:Torrent) => path.join(dir,"import-retries",metadata(row));
	function selectionKey(allowed:Set<string>, files:DirectImportFile[]) {
		return digest(JSON.stringify([[...allowed].sort(),files.map(file =>
			JSON.stringify([file.path,file.movieId,[...(file.episodeIds ?? [])].sort()])).sort()]));
	}
	const checked = (row:Torrent) => path.join(records,"checked-"+recordId(row));
	const findRow=(rows:Torrent[],hash:string)=>queueEntries(rows).find(t=>normalizeInfoHash(t.hash)===hash);
	const tagged=(row:Torrent,tag:string)=>splitTags(row.tags).includes(tag);
	const stripFailure=(rows:Torrent[])=>rows.map(t=>typeof t?.tags==="string"
		? {...t,tags:splitTags(t.tags).filter(tag=>tag!==FAILED).join(",")} : t);

	function evidence(row:Torrent):Journal[] {
		const file=checked(row)+".prior";
		return existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : [];
	}
	function keepEvidence(row:Torrent,saved:Journal) {
		const file=checked(row)+".prior";
		const prior=evidence(row).filter(old=>old.dispatch!==saved.dispatch);
		replace(file,JSON.stringify([...prior,saved]));
	}
	function retryState(row:Torrent): ImportState {
		const file = budget(row);
		const saved = existsSync(file) ? JSON.parse(readFileSync(file,"utf8")) : {attempts:0,nextTryAt:0};
		if (!Number.isSafeInteger(saved.attempts) || saved.attempts < 0 || !Number.isFinite(saved.nextTryAt)) {
			throw new Error("invalid retry state");
		}
		const selection = existsSync(checked(row)) ? readFileSync(checked(row),"utf8") : saved.selection;
		return {original:row,selection,attempts:saved.attempts,nextTryAt:saved.nextTryAt};
	}

	function replace(file:string,value:string) {
		writeFileSync(file+".tmp",value,{mode:0o600,flush:true});
		renameSync(file+".tmp",file);
	}

	function indexAliases(row:Torrent) {
		const key=recordId(row);
		mkdirSync(records,{recursive:true});
		for (const id of aliases(row)) {
			const file=aliasFile(id);
			if (!existsSync(file) || readFileSync(file,"utf8")!==key) replace(file,key);
		}
	}

	function saveBudget({original,selection,attempts,nextTryAt}:ImportState) {
		if (selection) {
			const file=checked(original);
			indexAliases(original);
			replace(file,selection);
		}
		const file=budget(original);
		mkdirSync(path.dirname(file),{recursive:true});
		replace(file,JSON.stringify({selection,attempts,nextTryAt}));
	}

	function persist(row:Torrent, entry:Journal) {
		const file=journal(row);
		indexAliases(row);
		const {infohash_v1,infohash_v2}=row;
		replace(file,JSON.stringify({...entry,infohash_v1,infohash_v2}));
	}

	function remember(row: Torrent, target?:DirectImportTarget, before?:DirectImportFileIds, files?:DirectImportFile[],selection?:string) {
		const sources = files?.flatMap(f => (f.episodeIds ?? (f.movieId ? [f.movieId] : [])).map(id =>
			[id,digest(f.path)] as [number,string]));
		const dispatch = randomUUID();
		persist(row,{dispatch,selection,metadata:metadata(row),ticket:boundTicket(row),recorded:now(),target,sources,
			before:before ? [...before].map(([id, old]) => [id, old ?? null]) : undefined});
		return dispatch;
	}

	// Re-grabs inherit prior dispatches. Only unsent preparations can be discarded.
	async function restoreJournal(row: Torrent): Promise<Journal | undefined> {
		if (!existsSync(journal(row))) {
			if (!existsSync(repair(row))) return;
			if (!awaitsDirectImport(row) || retryState(row).attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) return;
			if (!deps.queue || !authorized(row,await deps.queue(),false)) {
				throw new Error("repair authorization unavailable");
			}
			// Recheck the old target even after preview failure.
			const prior = readRecord(repair(row));
			if (!prior.completed || !prior.target) throw new Error("invalid repair record");
			renameSync(repair(row),journal(row));
		}
		const entry = readRecord(journal(row));
		const ticket = boundTicket(row);
		if (entry.completed && entry.previewReplacement && entry.metadata === metadata(row) &&
				tagged(row,SENT)) {
			if (deps.queue && authorized(row,await deps.queue()) && approved(dir,row,true)) {
				await deps.removeTags(normalizeInfoHash(row.hash),[SENT]);
			}
			throw new Error("refresh queue before replacement preview");
		}
		if (((ticket && entry.metadata !== metadata(row) && entry.ticket !== ticket) || (entry.completed && entry.previewReplacement && (ticket || entry.metadata===metadata(row)))) &&
				compatible({...row,infohash_v1:entry.infohash_v1,infohash_v2:entry.infohash_v2},row) &&
				deps.queue && authorized(row,await deps.queue(),false) && approved(dir,row,true)) {
			if (!entry.target) {
				rmSync(journal(row));
				return restoreJournal(row);
			}
			const media = "churn-" + (entry.target.service === "radarr" ? "movie" : "series") + "-" + entry.target.arrId;
			const sameTarget = tagged(row,media);
			if (entry.completed) {
				const replacement = parseMediaDownloadTag(row.tags);
				if (!replacement || (replacement.kind === "movie") !== (entry.target.service === "radarr")) {
					throw new Error("invalid replacement");
				}
				const files=await formerFiles(entry.target,!sameTarget);
				const wanted=targetIds(entry.target);
				const removed=!files;
				if (!sameTarget && !removed) {
					if (authorized(row,await deps.queue(),false)) {
						log("direct import: prior target still present for "+row.hash+"; verify the old mapping before retry-uncertain-import");
						await deps.addTags(normalizeInfoHash(row.hash),[FAILED]);
					}
					throw new Error("old target still present");
				}
				if (!files || wanted.some(id => files.get(id) === undefined) || entry.target.service === "sonarr") {
					// Require the next preview to confirm the new target.
					if (!authorized(row,await deps.queue(),false)) throw new Error("transfer changed");
					// Keep completions across restarts. Fill missing files only.
					renameSync(journal(row),repair(row));
					return;
				}
			}
			// Track the original dispatch. Preview replacements independently.
			persist(row,{...entry,ticket,metadata:metadata(row),previewReplacement:!entry.completed && (!sameTarget || entry.target.service === "sonarr")});
			// A new request for what the library already has.
			if (entry.completed) returnSpace(dir,row,now());
		}
		return readJournal(row);
	}

	function readJournal(row: Torrent): Journal | undefined {
		const file = journal(row);
		if (!existsSync(file)) return;
		const entry = readRecord(file);
		if (entry.metadata !== metadata(row) || !compatible({...row, infohash_v1:entry.infohash_v1, infohash_v2:entry.infohash_v2}, row)) {
			throw new Error("transfer identity changed");
		}
		return entry;
	}

	async function selectedNames(hash:string) {
		return (await deps.fileNames(hash)).filter(name => name && !path.posix.isAbsolute(name)
			&& !name.split("/").some(part => !part || part === "." || part === ".."));
	}

	async function poll(all:Torrent[],inspect=true) {
		const guard=claim(dir);
		if(!guard) { if(!inspect) throw Error("Scanner busy"); return; }
		try {
			try { await snapshot(dir,all,deps.root); }
			catch(e) {
				if(inspect && e instanceof ApiError && e.code==="queue_unavailable") return;
				throw e;
			}
			const valid=(r:Torrent)=>{
				try { recordId(r); return true; }
				catch {
					if(isImportedDirectDownload(r) && (tagged(r,SENT)||tagged(r,FAILED))) markUncertain(dir,r);
					log("direct import: invalid journal for "+r.hash);
					return false;
				}
			};
			const rows=queueEntries(all).filter(isDirectDownloadTorrent).filter(valid);
			for(const r of rows) if(!boundTicket(r) && (tagged(r,SENT)||tagged(r,FAILED)&&!existsSync(failureReceipt(dir,r))) &&
				!existsSync(journal(r)) && !legacyOutstanding(dir,r,true)) {
				if(tagged(r,SENT) && existsSync(budget(r)+".rollback") && deps.queue && authorized(r,await deps.queue(),false)) continue;
				markUncertain(dir,r);
			}
			if(inspect) await scan(rows);
		} finally { guard.close(); }
	}

	async function scan(torrents: Torrent[]): Promise<void> {

		const due:{row:Torrent,entry:Journal}[]=[];
    let starts = 0;
    for (const torrent of torrents) {
      const hash = normalizeInfoHash(torrent.hash ?? torrent.infohash_v1);
      if (!hash || !isImportedDirectDownload(torrent)) {
        continue;
      }

			const media = parseMediaDownloadTag(torrent.tags);
			if (!media || torrent.category !== (media.kind === "movie" ? "churn-movies" : "churn-tv")) continue;
			if (!approved(dir,torrent)) continue;
			let state: ImportState;
			try {
				state = retryState(torrent);
				const entry = await restoreJournal(torrent);
				// Require checked retry for an unknown legacy dispatch.
				if (!entry && !state.selection && unresolved(torrent)) {
					if(!splitTags(torrent.tags).some(t=>t===SENT||t===FAILED))
						await giveUp(hash,torrent,torrent.name ?? hash,"check pre-upgrade import history before retry");
					continue;
				}
				if (entry && (entry.infohash_v1 !== torrent.infohash_v1 || entry.infohash_v2 !== torrent.infohash_v2)) {
					if(!deps.queue || !authorized(torrent,stripFailure(await deps.queue()),tagged(torrent,SENT)) || !approved(dir,torrent,true)) continue;
					persist(torrent,entry);
				}
				if (entry?.completed) {
					if (entry.previewReplacement || entry.target?.arrId !== media.arrId ||
							entry.target.service !== (media.kind === "movie" ? "radarr" : "sonarr")) continue;
					if (tagged(torrent,FAILED) && deps.queue) {
						const rows = await deps.queue();
						const stripped = stripFailure(rows);
						if (authorized(torrent,stripped) || authorized(torrent,stripped,false)) {
							await deps.removeTags(hash,[FAILED]);
						}
						continue;
					}
					if (!tagged(torrent,SENT) && deps.queue &&
							authorized(torrent,await deps.queue(),false)) {
						await deps.addTags(hash,[SENT]);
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
					if (entry.target && entry.before) {
						if ((entry.reviewAt ?? 0)<=now()) due.push({row:torrent,entry});
					}
					else if (tagged(torrent,FAILED)) {
						const rows = await deps.queue!();
						const withoutFailure = stripFailure(rows);
						if (authorized(torrent,withoutFailure,false) && queueEntries(rows).some(t =>
								compatible(torrent,t) && tagged(t,FAILED))) rmSync(journal(torrent));
					} else await untag(hash, torrent);
					continue;
				}
			} catch {
				log("direct import: cannot verify the outstanding import for " + hash);
				continue;
			}
			if (state.attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) {
				if (tagged(torrent,FAILED)) continue;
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
		// Oldest reviews first.
		due.sort((a,b)=>(a.entry.reviewAt??a.entry.recorded)-(b.entry.reviewAt??b.entry.recorded));
		for(const {row,entry} of due.slice(0,2)) {
			const latest=readJournal(row);
			if(!latest || latest.dispatch!==entry.dispatch || latest.completed || latest.command) continue;
			const delay=Math.min(300000,(entry.delay??7500)*2);
			persist(row,{...latest,delay,reviewAt:now()+delay});
			await retryStatus(normalizeInfoHash(row.hash ?? row.infohash_v1),row);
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
	const unresolved = (row:Torrent) => !existsSync(repair(row)) && legacyOutstanding(dir,row);
	async function idle(service:ArrServiceId) {
		const commands=await deps.commands?.(service);
		return Array.isArray(commands) && commands.every(c=>c.name && (!c.name.toLowerCase().includes("manualimport") || ended(c)));
	}
	const boundary = (saved:Journal) => Math.floor(saved.recorded/1000)*1000;
	function retryable(row:Torrent,files:DirectImportFileIds,selection:string) {
		return [...files.values()].every(id=>id===undefined) || evidence(row).some(e=>
			e.definitive && e.selection===selection && e.before?.length===files.size &&
			e.before.every(([id,v])=>files.has(id)&&files.get(id)===(v??undefined)));
	}
	async function clearPrior(row:Torrent,saved:Journal) {
		if (!saved.target || !saved.before || !deps.history) return false;
		const history = await deps.history(saved.target.service,new Date(saved.definitive||existsSync(repair(row))?boundary(saved):0).toISOString());
		if (conflicts(row,saved,history)) return false;
		const files = await deps.fileIds(saved.target);
		return files.size === saved.before.length && saved.before.every(([id,old]) =>
			(old === null || saved.definitive) && files.has(id) && files.get(id) === (old ?? undefined));
	}
	async function clearHistory(row:Torrent,{service,arrId,episodeIds}:DirectImportTarget,allowed:Set<string>,key:string) {
				const prior=evidence(row);
				for (const old of prior) if (!await clearPrior(row,old)) return false;
				const history = await deps.history?.(service,new Date(prior.length&&(existsSync(repair(row))||prior.every(e=>e.definitive&&e.selection===key))?boundary(prior[0]!):0).toISOString());
				if (!Array.isArray(history) || history.some(h => aliases(row).includes(normalizeInfoHash(h.downloadId)) ||
						(h.data?.droppedPath && allowed.has(h.data.droppedPath)) ||
						((!h.downloadId || !h.data?.droppedPath) && (service === "radarr" ? !h.movieId || h.movieId === arrId :
							!h.episodeId || episodeIds.includes(h.episodeId))))) return false;
		return true;
	}

	async function repairSelection(torrent:Torrent,target:DirectImportTarget,files:DirectImportFile[],before:DirectImportFileIds) {
		const {service}=target;
		const ids = (file:DirectImportFile) => file.episodeIds ?? (file.movieId ? [file.movieId] : []);
		const prior = readRecord(repair(torrent));
		if (!prior.completed || !prior.target) throw new Error("invalid repair evidence");
		const same = prior.target.arrId === target.arrId && prior.target.service === target.service;
		const required = [...new Set([...(same ? targetIds(prior.target) : []), ...targetIds(target)])];
		const known = await deps.fileIds({...target,episodeIds:service === "sonarr" ? required : []});
		const missing = required.filter(id => known.has(id) && known.get(id) === undefined);
		if (!required.length || required.some(id => !known.has(id))) throw new Error("unknown repair target");
		files = files.filter(file => ids(file).length && ids(file).every(id =>
			missing.includes(id) && before.has(id) && before.get(id) === undefined));
		const selected = new Set(files.flatMap(ids));
		target.episodeIds = target.episodeIds.filter(id => selected.has(id));
		before = new Map([...before].filter(([id]) => selected.has(id)));
		return {prior,same,missing,required,files,before,selected};
	}

	const ended = (command:ServarrCommand) => ["completed","failed","aborted","cancelled","orphaned"].includes((command.status ?? "").toLowerCase());
	/** An arr can reuse a command number after its database was reset. */
	const isCommand = (command:ServarrCommand,{id,startedAt}:{id:number;startedAt:number}) => command.id===id &&
		command.name?.toLowerCase()==="manualimport" && !!command.queued && Math.abs(Date.parse(command.queued)-startedAt)<=60000;

	/** Whether an earlier import can bring nothing more in. Time alone never
	 * proves that it cannot: its command, its history or an arr without imports does. */
	async function isOver(entry:Journal): Promise<boolean> {
		const {service}=entry.target!;
		if (entry.command) {
			const command=await deps.command(service,entry.command.id).catch(()=>undefined);
			if (command && isCommand(command,entry.command)) return ended(command);
		}
		const since=boundary(entry);
		const history=await deps.history?.(service,new Date(since).toISOString()).catch(()=>undefined);
		if (Array.isArray(history) && entry.sources?.length && entry.sources.every(([id,source])=>history.some(h=>
				h.eventType==="downloadFolderImported" && Date.parse(h.date ?? "")>=since && id===(service==="radarr" ? h.movieId : h.episodeId) &&
				typeof h.data?.droppedPath==="string" && digest(h.data.droppedPath)===source))) return true;
		return now()-entry.recorded>=timeoutMs && await idle(service).catch(()=>false);
	}

	// The scan lock covers this check through publication. Even an absent
	// torrent can still have a queued command in Sonarr or Radarr.
	async function earlierOver(target: DirectImportTarget): Promise<boolean> {
		let over = true;
		for (const key of existsSync(records) ? readdirSync(records) : []) {
			if (!/^[a-f0-9]{64}$/.test(key)) continue;
			const file=path.join(records,key), entry=readRecord(file), prior=entry.target;
			if (entry.completed || entry.definitive || entry.finished || prior?.service!==target.service ||
				prior.arrId!==target.arrId || !targetIds(prior).some(id=>targetIds(target).includes(id))) continue;
			if (await isOver(entry)) replace(file,JSON.stringify({...entry,finished:true}));
			else over=false;
		}
		return over;
	}

  async function start(
    hash: string,
    torrent: Torrent,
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
    let sizes: Map<string, number>;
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
    let preparation: string;
    let dispatch: string;
    let old:DirectImportTarget|undefined;
    let before: DirectImportFileIds;
		try {
			// Read the library only after this, or what the earlier import brings looks like a change.
			if (!await earlierOver(target)) return false;
		} catch {
			// Nothing is wrong with this download, so it uses up no attempt.
			log(`direct import: ${name} waits, cannot read the earlier imports`);
			return false;
		}
    try {
      before = await deps.fileIds(target);
			if ([...before.values()].some(id=>id!==undefined && (!Number.isSafeInteger(id)||id<=0))) return false;
			const baseline = targetIds(target);
			if (!baseline.length || baseline.length !== before.size || baseline.some(id => !before.has(id))) {
				throw new Error("incomplete file IDs for selected targets");
			}
			if (existsSync(repair(torrent))) {
				const result=await repairSelection(torrent,target,files,before);
				const {prior,same,missing,required,selected}=result;
				if(!same) old=prior.target;
				if(!prior.target) throw Error("missing target");
				if (same && !missing.length) {
					if (!deps.queue || !authorized(torrent,await deps.queue(),false)) return false;
					persist(torrent,{...prior,previewReplacement:false,metadata:metadata(torrent),ticket:boundTicket(torrent),
						target:{...target,episodeIds:service==="sonarr" ? required : []}});
					rmSync(repair(torrent));
					returnSpace(dir,torrent,now());
					return false;
				}
				files=result.files;
				before=result.before;
				if (!files.length || missing.some(id => !selected.has(id))) {
					await fail(hash,name,state,"cannot restore missing episodes without replacing existing files");
					return false;
				}
			}
			if (state.selection===metadata(torrent) && [...before.values()].every(id=>id===undefined)) {
				state.selection=selectionKey(allowed,files);
				saveBudget(state);
			}
			if (state.selection && (state.selection !== selectionKey(allowed,files) ||
					!retryable(torrent,before,state.selection))) {
				await giveUp(hash,torrent,name,"authorized selection changed");
				return false;
			}
			if (!deps.queue) return false;
			const verified = await deps.queue();
			if (!authorized(torrent,verified,false)) return false;
			const verifiedRow = {...findRow(verified,hash)!};
			// A newly disclosed alias may already have an outstanding dispatch.
			if (retryState(verifiedRow).selection !== state.selection || existsSync(journal(verifiedRow)) || repair(verifiedRow) !== repair(torrent)) return false;
			if (!state.selection && unresolved(verifiedRow)) return false;
			torrent = verifiedRow;
			state.original = torrent;
			if (!approved(dir,torrent,true)) return false;
      // Tag first: if churn stops between sending the import and tagging it,
      // the next start must not send the same import again.
      preparation = remember(torrent);
      await deps.addTags(hash, [SENT]);
    } catch (error) {
      await fail(hash, name, state, `could not prepare the import: ${errorMessage(error)}`);
      return false;
    }

    let command: ServarrCommand;
    try {
			const selected = new Set((await selectedNames(hash)).map(name => path.posix.join(save,name)));
			const rows = await deps.queue();
			if (!authorized(torrent, rows)) {
				if(authorized(torrent,rows,false)) rmSync(journal(torrent));
				await fail(hash,name,state,"cannot verify import marker");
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
				if (!await clearHistory(torrent,target,allowed,state.selection)) {
					await fail(hash,name,state,"conflicting import evidence","stop");
					return false;
				}
				if (!await idle(service)) {
					state.nextTryAt=now()+retryMs;
					saveBudget(state);
					await untag(hash,torrent);
					return false;
				}
			}
			if(old && await formerFiles(old)) throw Error("prior target changed");
			const current = await deps.fileIds(target);
			if (current.size !== before.size || [...before.keys()].some(id => !current.has(id) || current.get(id) !== before.get(id))) {
				state.selection=selectionKey(allowed,files);
				await fail(hash,name,state,"target changed","stop");
				return false;
			}
			const latest = new Set((await selectedNames(hash)).map(name => path.posix.join(save,name)));
			if (latest.size !== allowed.size || [...allowed].some(file => !latest.has(file))) {
				await fail(hash,name,state,"selection changed",true);
				return false;
			}
			const final = await deps.queue();
			if (!authorized(torrent,final)) {
				await fail(hash,name,state,"authorization changed");
				return false;
			}
			const last = findRow(final,hash)!;
			if (state.selection && aliases(last).some(id=>!aliases(torrent).includes(id))) {
				await untag(hash,last);
				return false;
			}
			torrent = {...last};
			if (!approved(dir,torrent,true) || readJournal(torrent)?.dispatch !== preparation ||
					retryState(torrent).selection !== state.selection || (!state.selection && unresolved(torrent))) return false;
			state.original = torrent;
			try {
				rememberImport(hash, torrent, service, target.arrId, before, files, sizes);
			} catch (error) {
				// Nothing is wrong with the download, so this does not use up an attempt.
				log(`direct import: ${name} waits, could not save its import: ${errorMessage(error)}`);
				state.nextTryAt=now()+retryMs;
				saveBudget(state);
				await untag(hash,torrent);
				return false;
			}
			dispatch = remember(torrent, target, before, files,selectionKey(allowed,files));
		} catch {
			await fail(hash,name,state,"verification unavailable",true);
      return false;
    }
		try {
			command = await deps.start(service, files.map(file => ({...file,downloadId:hash})));
		} catch (error) {
			const rejected = error instanceof UpstreamError && (error.undelivered || error.kind === "unauthorized" || (error.kind === "http" &&
					[400, 401, 403, 404, 405, 413, 415, 422].includes(error.status ?? 0)));
			if (!rejected) {
				// Keep markers on ambiguity.
				await reconcileUncertain(hash, torrent);
				return true;
			}
			const saved=readJournal(torrent);
			if(saved?.dispatch!==dispatch) return true;
			keepEvidence(torrent,{...saved,definitive:true});
			state.selection=saved.selection;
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

	async function reconcileUncertain(hash: string, original: Torrent, finished=false): Promise<void> {
		const record = readJournal(original);
		if (record) persist(original,{...record,command:undefined,finished:finished||record.finished,reviewAt:now()});
		await retryStatus(hash, original);
	}

	async function retryStatus(hash: string, original: Torrent) {
		try {
			const saved = readJournal(original);
			if (!saved?.before || !saved.target) return;
			const before: DirectImportFileIds = new Map(saved.before.map(([id, old]) => [id, old ?? undefined]));
			const after = await deps.fileIds(saved.target).catch(() => undefined);
			if (!deps.queue) return;
			const marked = (rows:Torrent[]) => queueEntries(rows).some(t =>
				compatible(original,t) && tagged(t,FAILED));
			const queue = deps.queue;
			async function snapshot() {
				const rows = await queue();
				const current = findRow(rows,hash);
				if (current && compatible(original,current) && aliases(current).some(id=>!aliases(original).includes(id)) &&
						authorized(original,stripFailure(rows),tagged(current,SENT))) {
					const record = readJournal(current);
					if (!record || record.dispatch !== saved?.dispatch || !approved(dir,current,true))
						throw Error("unverified alias");
					persist(current,record);
					original = current;
				}
				return rows;
			}
			let rows = await snapshot();
			const stripped = () => stripFailure(rows);
			if (authorized(original, stripped(), false)) {
				await deps.addTags(hash,[SENT]);
				rows = await snapshot();
			}
			if (!authorized(original, stripped())) return;
			const target = saved.target;
			const ids = aliases(original);
			// Servarr truncates to seconds.
			const since = Math.floor(saved.recorded / 1000) * 1000;
			const history = after && [...after].some(([id,file]) => file !== undefined && file !== before.get(id)) && deps.history
				? await deps.history(target.service,new Date(since).toISOString()).catch(() => []) : [];
			const landed = history.filter(h => h.eventType === "downloadFolderImported" &&
				Date.parse(h.date ?? "") >= since && (!h.downloadId || ids.includes(normalizeInfoHash(h.downloadId))) &&
					(h.data?.droppedPath == null ? !!h.downloadId : typeof h.data.droppedPath === "string" && saved.sources?.some(([id,source]) =>
							id === (target.service === "radarr" ? h.movieId : h.episodeId) && source === digest(h.data!.droppedPath!))));
			const came = (id:number) => landed.some(h => target.service === "radarr" ? h.movieId === id : h.seriesId === target.arrId && h.episodeId === id);
			// What an import that is over left out, as long as the library has no file for it.
			const rest = target.service === "radarr" ? [] : target.episodeIds.filter(id => !came(id));
			const arrived = (files:DirectImportFileIds) => new Map([...files].filter(([id]) => !rest.includes(id)));
			const matches = after && targetIds(target).some(came) && importLanded(arrived(before),arrived(after)) &&
				rest.every(id => after.has(id) && before.get(id) === undefined && after.get(id) === undefined) &&
				(!rest.length || saved.finished || await isOver(saved));
			rows = await snapshot();
			if (!authorized(original, stripped())) return;
			const current=matches && await deps.fileIds(target);
			if (current && after && targetIds(target).every(id=>current.has(id) && (current.get(id)!=null)!==rest.includes(id) && current.get(id)===after.get(id))) {
				if (marked(rows)) {
					await deps.removeTags(hash,[FAILED]);
					if (!authorized(original,await snapshot())) return;
				}
				// The next attempt brings only what is still missing.
				let completedTarget = target, remaining=rest.length>0;
				if (existsSync(repair(original))) {
					const prior = readRecord(repair(original));
					if (!prior.completed || !prior.target) throw new Error("invalid repair record");
					if (target.service === "sonarr" && prior.target.service === target.service && prior.target.arrId === target.arrId) {
						completedTarget = {...target,episodeIds:[...new Set([...prior.target.episodeIds,...target.episodeIds])]};
						const combined = await deps.fileIds(completedTarget);
						if(completedTarget.episodeIds.some(id=>!combined.has(id)) || target.episodeIds.some(id=>!rest.includes(id) && combined.get(id)===undefined)) return;
						remaining=completedTarget.episodeIds.some(id=>combined.get(id)===undefined);
					}
				}
				rows = await snapshot();
				if (!authorized(original,rows)) return;
				const final=findRow(rows,hash)!;
				if (!approved(dir,final,true) || readJournal(final)?.dispatch!==saved.dispatch) return;
				persist(final,{...saved,target:completedTarget,command:undefined,completed:true,previewReplacement:remaining||saved.previewReplacement});
				rmSync(repair(original),{force:true});
				rmSync(checked(original)+".prior",{force:true});
				rmSync(checked(original),{force:true});
				rmSync(budget(original),{force:true});
				if(!remaining) {
					returnSpace(dir,final,now());
					log(`direct import: ${original.name ?? hash} is in the library`);
				}
				return;
			}
			if (!marked(rows) && authorized(original, rows)) {
				log("direct import: status uncertain, check import history for " + (original.name ?? hash));
				if(!boundTicket(original) && retryState(original).attempts>=DIRECT_IMPORT_MAX_ATTEMPTS)
				writeFileSync(failureReceipt(dir,original),"failed",{flush:true});
			await deps.addTags(hash, [FAILED]);
				rows = await snapshot();
			}
		} catch { log("direct import: status reconciliation pending for " + hash); }
	}

	function conflicts(row:Torrent, saved:Journal, history:ServarrHistoryRecord[]) {
		const target = saved.target;
		if (!target || !Array.isArray(history)) return true;
		return history.some(h => aliases(row).includes(normalizeInfoHash(h.downloadId)) ||
			(typeof h.data?.droppedPath === "string" && saved.sources?.some(([,source]) => source === digest(h.data!.droppedPath!))) ||
			(target.service === "radarr" ? !h.movieId || h.movieId === target.arrId :
				!h.seriesId || target.episodeIds.includes(h.episodeId ?? -1) || (h.seriesId === target.arrId && !h.episodeId)));
	}

	async function follow(hash: string, torrent: Torrent, state: ImportState): Promise<void> {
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
		if (ended(command)) {
			const ours = isCommand(command,{id:running.commandId,startedAt:running.startedAt});
			const after = await deps.fileIds(running.target).catch(() => undefined);
			if (!after) return reconcile();
			// Packs can fail partially.
			if (!after.size || [...after.values(),...running.before.values()].some(id => id !== undefined && id <= 0) || after.size !== running.before.size || [...running.before].some(([id,old]) =>
					!after.has(id) || after.get(id) !== old)) {
				await reconcileUncertain(hash,running.original,ours);
        return;
      }
			const saved = readJournal(running.original);
			const members = command.body?.files;
			const expected = new Set(saved?.sources?.map(([,source])=>source));
			if (!Array.isArray(members) || !expected.size || members.length !== expected.size ||
					new Set(members.map(file=>file.path)).size !== expected.size || !ours ||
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
				await reconcileUncertain(hash,running.original,ours);
        return;
      }
			const history = saved && await deps.history?.(running.service,
				new Date(Math.floor(saved.recorded/1000)*1000).toISOString()).catch(() => undefined);
			if (!history) return reconcile();
			if (!saved || conflicts(running.original,saved,history)) {
				await reconcileUncertain(hash,running.original,ours);
				return;
			}
			keepEvidence(running.original,{...saved,definitive:true});
			state.selection=saved.previewReplacement && saved.target?.arrId!==parseMediaDownloadTag(torrent.tags)?.arrId ? metadata(torrent) : saved.selection;
      state.running = undefined;
      await fail(hash, name, state, status === "completed" ? running.service + " finished without importing it"
        : running.service + " import " + status + (command.message ? ": " + command.message : ""),true);
      return;
    }
    await reconcile();
  }

  async function fail(hash: string, name: string, state: ImportState, reason: string, rollback: boolean | "stop" = false): Promise<void> {
    state.attempts = rollback==="stop" ? DIRECT_IMPORT_MAX_ATTEMPTS : state.attempts+1;
    state.nextTryAt = now() + retryMs;
    saveBudget(state);
    if (rollback) await untag(hash,state.original);
    if (state.attempts >= DIRECT_IMPORT_MAX_ATTEMPTS) {
      await giveUp(hash, state.original, name, reason);
      return;
    }
    log(`direct import: ${name} failed (attempt ${state.attempts}): ${reason}`);
  }

  async function giveUp(hash: string, original: Torrent, name: string, reason: string): Promise<void> {
    log(`direct import: giving up on ${name}: ${reason}`);
    try {
			if (!deps.queue || !authorized(original, await deps.queue(), false)) return;
			if(!boundTicket(original) && retryState(original).attempts>=DIRECT_IMPORT_MAX_ATTEMPTS)
				writeFileSync(failureReceipt(dir,original),"failed",{flush:true});
			await deps.addTags(hash, [FAILED]);
			const updated = await deps.queue();
			if (queueEntries(updated).some(row => compatible(original,row) && tagged(row,FAILED))) {
				const record = readJournal(original);
				if (record && !record.target) rmSync(journal(original));
			}
    } catch {
      // Keep the state; the next poll tries to tag it again.
    }
  }

  async function untag(hash: string, original: Torrent): Promise<void> {
    try {
			remember(original);
			if (!deps.queue) return;
			let rows = await deps.queue();
			if (authorized(original, rows)) {
				await deps.removeTags(hash, [SENT]);
				rows = await deps.queue();
			}
			if (authorized(original, rows, false)) {
				const file=budget(original)+".rollback";
				mkdirSync(path.dirname(file),{recursive:true});
				renameSync(journal(original),file);
			}
    } catch {
			log("direct import: rollback pending until the transfer can be verified");
		}
	}

	// Stop the scanner and check history and active imports first.
	async function authorizeRetry(hash:string, media:string) {
		const guard = claim(dir);
		if (!guard) throw new Error("Scanner busy. No retry authorized.");
		try { await checkRetry(hash,media); } finally { guard.close(); }
	}

	async function checkRetry(hash:string, media:string) {
		const refuse = () => new Error("Import outcome is not clear. No retry authorized.");
		if (!deps.queue || !deps.history || !deps.commands || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw refuse();
		const rows = await deps.queue();
		const row = findRow(rows,hash);

		const sent = row && tagged(row,SENT) &&
			!boundTicket(row) && legacyOutstanding(dir,row) && !existsSync(journal(row));
		const late = row && !approved(dir,row) && canRecoverLegacy(dir,row,await deps.root?.()) &&
			!existsSync(journal(row)) && !existsSync(repair(row)) && !existsSync(checked(row)) && !existsSync(budget(row));
		const lost=row && !boundTicket(row) && !tagged(row,SENT) && !tagged(row,FAILED) &&
			!existsSync(journal(row)) && !approved(dir,row) && approved(dir,row,false,true);
		if (!row || (!lost && !sent && !tagged(row,FAILED)) ||
				!tagged(row,media) || (!lost && !late && !approved(dir,row))) throw refuse();
		const link = parseMediaDownloadTag(row.tags);
		if (!link || media !== "churn-" + link.kind + "-" + link.arrId) throw refuse();
		// Keep the old journal while verifying the replacement.
		if (existsSync(journal(row)) && boundTicket(row)) {
			const prior = readRecord(journal(row));
			const old = prior.target;
			if (prior.completed && old && (prior.previewReplacement || prior.ticket !== boundTicket(row)) &&
					old.arrId !== link.arrId && old.service === (link.kind === "movie" ? "radarr" : "sonarr")) {
				if (!compatible({...row,infohash_v1:prior.infohash_v1,infohash_v2:prior.infohash_v2},row) ||
						!authorized(row,stripFailure(rows),false)) throw refuse();
				if(await formerFiles(old)) throw refuse();
				const latest = await deps.queue();
				if (!authorized(row,stripFailure(latest),false) ||
						!queueEntries(latest).some(t => transferKey(t) === transferKey(row) && tagged(t,FAILED))) throw refuse();
				await deps.removeTags(hash,[FAILED]);
				if (!authorized(row,await deps.queue(),false)) throw refuse();
				return;
			}
		}
		const checkedSelection = async () => {
			if (!deps.history) throw refuse();
			const root = row.save_path, content = row.content_path;
			if (!root || !content || !path.posix.isAbsolute(root) || path.posix.resolve(root) === "/" ||
					!path.posix.isAbsolute(content) || content.split("/").includes("..") ||
					(content !== root && !content.startsWith(path.posix.resolve(root)+"/"))) throw refuse();
				// After a timeout verify each preview target is absent and has no import history.
				const service = link.kind === "movie" ? "radarr" : "sonarr";
				const names = await selectedNames(hash);
				const allowed = new Set(names.map(name => path.posix.join(root,name)));
				const single = names.length === 1 && (content === root || allowed.has(content));
				const preview = await previewFor(service,single ? path.posix.join(root,names[0]!) : content,single);
				let selected = importableFiles(preview.filter(f => f.path && allowed.has(f.path)),link.kind,link.arrId);
				const target={service,arrId:link.arrId,episodeIds:[...new Set(selected.flatMap(f=>f.episodeIds ?? []))]} as DirectImportTarget;
				let files=await deps.fileIds(target);
				if (existsSync(repair(row))) {
					const result=await repairSelection(row,target,selected,files);
					if(result.missing.some(id=>!result.selected.has(id))) throw refuse();
					files=result.before;
					selected=result.files;
				}
				const required=targetIds(target);
				if (!selected.length || !required.length) throw refuse();
				const selection = selectionKey(allowed,selected);
				if (required.some(id => !files.has(id)) || !retryable(row,files,selection)) throw refuse();
				if (!await clearHistory(row,target,allowed,selection)) throw refuse();
			return selection;
		};
		const saved = readJournal(row);
		if (!saved) {
			const service=link.kind==="movie"?"radarr":"sonarr";
			if(!authorized(row,stripFailure(rows),!!sent)||!await idle(service)) throw refuse();
			let selection:string|undefined;
			if (lost || sent || !existsSync(budget(row)) || retryState(row).selection || unresolved(row)) {
				selection = await checkedSelection();
			}
			const latest = await deps.queue();
			if (!authorized(row,stripFailure(latest),!!sent) ||
					!queueEntries(latest).some(t => compatible(row,t) && (lost ? !tagged(t,FAILED) : tagged(t,sent ? SENT : FAILED)))) throw refuse();
			if (late && (!await idle(service) ||
					!queueEntries(latest).some(t=>transferKey(t)===transferKey(row)))) throw refuse();
			if (selection) {
				recordLegacyRetry(dir,row,late);
				saveBudget({original:row,selection,attempts:0,nextTryAt:0});
			}
			if(!lost) await deps.removeTags(hash,sent ? [FAILED,SENT] : [FAILED]);
			if (!authorized(row,await deps.queue(),false) || existsSync(journal(row))) throw refuse();
			rmSync(failureReceipt(dir,row),{force:true});
			if (!selection) rmSync(budget(row),{force:true});
			return;
    }
		if (!authorized(row,stripFailure(rows))) throw refuse();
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
		if (!authorized(row,stripFailure(latest)) ||
				!queueEntries(latest).some(t => transferKey(t) === transferKey(row) && tagged(t,FAILED))) throw refuse();
		await deps.removeTags(hash,[FAILED]);
		if (!authorized(row,await deps.queue())) throw refuse();
		keepEvidence(row,saved);
		saveBudget({original:row,attempts:0,nextTryAt:0,selection});
		// Clear the journal last.
		await deps.removeTags(hash,[SENT]);
		if (!authorized(row,await deps.queue(),false)) throw refuse();
		rmSync(journal(row));
  }

	function recheck(row:Torrent) {
		if(!tagged(row,SENT)) return ![repair,budget,checked,journal].some(file=>existsSync(file(row)));
		const guard=claim(dir);
		if(!guard) return false;
		try {
			const entry=readJournal(row);
			if(!entry?.completed || !entry.target || entry.ticket!==boundTicket(row)) return false;
			persist(row,{...entry,previewReplacement:true});
			return true;
		} finally {guard.close()}
	}
  return { recheck, snapshot:rows=>withGrants(()=>poll(rows,false)), poll:rows=>withGrants(()=>poll(rows)), authorizeRetry };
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
    commands: service => arr(service).getCommands(),
    history: (service,since) => arr(service).getImportsSince(since),
    root:()=>qbittorrent().getDefaultSavePath(),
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
        if (movie.id !== target.arrId) throw new Error("Unexpected library movie");
        ids.set(target.arrId, libraryFileId(movie.hasFile, movie.movieFile?.id));
        return ids;
      }
      const wanted = new Set(target.episodeIds);
      for (const episode of await arr("sonarr").getEpisodes(target.arrId)) {
        if (typeof episode.id === "number" && wanted.has(episode.id)) {
          if (ids.has(episode.id) || episode.seriesId !== target.arrId) throw new Error("Unexpected library episode");
          ids.set(episode.id, libraryFileId(episode.hasFile, episode.episodeFileId));
        }
      }
      return ids;
    },
    addTags: (hash, tags) => qbittorrent().addTags([hash], tags),
    removeTags: (hash, tags) => qbittorrent().removeTags([hash], tags),
  };
}
