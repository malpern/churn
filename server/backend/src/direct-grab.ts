import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { existsSync, lstatSync, readFileSync, linkSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import type { AuthUser } from "./auth.js";
import type { AppConfig } from "./config.js";
import { downloadHolds } from "./download-holds.js";
import { ApiError, UpstreamError } from "./errors.js";
import {
  createQbittorrentClient,
  normalizeInfoHash,
  type QbittorrentTorrent as Torrent,
} from "./upstream/qbittorrent.js";
import { errorMessage } from "./upstream/states.js";

// Death releases the lock but preserves the dispatch journal.
export function claim(dir:string,name="import-scan") {
	mkdirSync(dir,{recursive:true});
	const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
	const db = new DatabaseSync(path.join(dir,name+".sqlite"));
	try {
		db.exec("BEGIN IMMEDIATE");
		return db;
	} catch (error) {
		db.close();
		if ((error as {errcode?:number}).errcode === 5) return;
		throw error;
	}
}


function importedTicket(dir:string,row:Torrent,ticket:string) {
	try {
		const file=importRecords(dir).journal(row);
		if(!statEntry(file)) return false;
		const entry=JSON.parse(readFileSync(file,"utf8"));
		return entry.completed===true && entry.ticket===ticket;
	} catch { return false; }
}

/** Applied to every download churn sends straight to qBittorrent. */
export const DIRECT_DOWNLOAD_TAG = "churn-direct";

/**
 * Direct downloads seed outside the library. Sonarr or Radarr imports a
 * copy. Keep the state directory across upgrades. Versioned transfers need
 * both the verified receipt and queue tags. The journal tracks preparation,
 * dispatch and uncertain outcomes. Never clear status tags to force a retry.
 * Use scripts/recover-pending-import.ts for staged transfers or, after checking
 * history and stopping the scanner, scripts/retry-uncertain-import.ts.
 */
const PENDING = "churn-unverified";
export const DIRECT_IMPORT_TAG = "churn-import";
const SENT = "churn-imported";
const FAILED = "churn-import-failed";

export { PENDING as DIRECT_PENDING_TAG, SENT as DIRECT_IMPORTED_TAG, FAILED as DIRECT_IMPORT_FAILED_TAG };

const OWNER_TAG_PREFIX = "churn-user-";
const OWNER_TAG_PATTERN = /^churn-user-([0-9a-f]{16})$/;

const MEDIA_TAG_PATTERN = /^churn-(movie|series)-(\d+)$/;
const COVERAGE_TAG_PATTERN = /^churn-covers-s(\d+(?:\+\d+)*)(?:-e(\d+(?:\+\d+)*))?$/;

/** qBittorrent's download folder as the installer sets it up (qbittorrent-init.sh). */
const DEFAULT_DOWNLOAD_ROOT = "/data";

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
const LEGACY_DIRECT_CATEGORIES: Record<string, string> = {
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

/** Match held space against one complete queue listing. */
export function observeDownloads(
  dir: string,
  rows: Torrent[],
  active: (row: Torrent) => boolean,
): void {
  if (!Array.isArray(rows) || !existsSync(path.join(dir, "download-holds.sqlite"))) return;
  downloadHolds(dir).observe((ticket, owner) => {
    const own = rows.filter(row => typeof row?.tags !== "string" || splitTags(row.tags).includes(ticket) || boundTicket(row) === ticket);
    // Unreadable tags might belong to this download, so they never count as absence.
    if (own.length === 0) return "absent";
    return own.some(row => typeof row?.tags === "string" && ownerTagMatches(row.tags, owner) &&
      [row.hash, row.infohash_v1, row.infohash_v2].some(transferId) &&
      typeof row.size === "number" && Number.isFinite(row.size) && row.size > 0 &&
      (active(row) || importedTicket(dir, row, ticket))) ? "accounted" : "present";
  });
}

/** True when qBittorrent said no or was never reached. A lost answer proves neither. */
export function refusedAdd(error: unknown): boolean {
  return error instanceof UpstreamError && (error.undelivered || error.kind === "unauthorized" ||
    (error.kind === "http" && (error.status ?? 400) < 500 && error.status !== 408));
}

type GrabClient = Pick<ReturnType<typeof createQbittorrentClient>,
	"removeTags" | "deleteRequestTag" | "getDefaultSavePath" | "ensureCategory" | "getTorrents" | "addTorrent" | "addTags">;

export function directGrabLifetime(app: import("fastify").FastifyInstance) {
	const pending = new Set<Promise<void>>();
	const shutdown = new AbortController();
	app.addHook("onClose", async () => {
		shutdown.abort();
		await Promise.allSettled(pending);
	});
	return {
		...app.hasDecorator("grabClock") ? app.getDecorator<Pick<DirectGrabOptions,"pause"|"monotonic">>("grabClock") : {},
		signal: shutdown.signal,
		deferCleanup(work: () => Promise<void>) {
			const task = work().catch(() => console.warn("qBittorrent request reconciliation failed"));
			pending.add(task);
			void task.finally(() => pending.delete(task));
		},
	};
}

export interface DirectGrabOptions {
	onLateConfirmation?: () => Promise<void>;
	signal?: AbortSignal;
	client?: GrabClient;
	deferCleanup?: (work: () => Promise<void>) => void;
	monotonic?: () => number;
	pause?: (ms: number) => Promise<void>;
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
  otherOwner?:boolean;
}

/**
 * qBittorrent can fetch the Prowlarr download URL directly because both
 * containers share gluetun's network namespace. Magnet URLs are used first so
 * no HTTP fetch is needed. A bare HTTP GUID is only a landing page, not a file.
 */
export function isDirectDownloadTorrent(torrent: Torrent): boolean {
  return splitTags(torrent.tags).includes(DIRECT_DOWNLOAD_TAG);
}

/** Status line for a finished direct download that is not playable yet. */
function uncertain(dir:string,r:Torrent){
	return !boundTicket(r)&&legacyOutstanding(dir,r)&&!["retry-","recovered-"].some(p=>statEntry(receipt(dir,p+legacyKey(r))));
}
const receiptPresent = Symbol("verified transfer");
function queueIndex(torrents:Torrent[]){
	const tickets = new Set<string>();
	const counts = new Map<string,number>();
	for (const row of torrents) {
		if (!row) continue;
		if (typeof row.tags === "string") for (const tag of splitTags(row.tags)) tickets.add(tag);
		for (const id of new Set(identities(row))) counts.set(id,(counts.get(id) ?? 0)+1);
	}
	return {counts,tickets};
}
function mapped(row:Torrent,category=row.category) {
	const media=parseMediaDownloadTag(row.tags);
	return media && directDownloadCategory(media.kind)===category;
}
export function importRecords(dir:string) {
	const digest = (value:string) => createHash("sha256").update(value).digest("hex");
	const records = path.join(dir,"import-journal");
	const aliasFile = (id:string) => path.join(records,"alias-"+digest(id));
	const aliases = (row:Torrent) => [...new Set([row.hash,row.infohash_v1,row.infohash_v2]
		.map(normalizeInfoHash).filter(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id) && !/^0+$/.test(id)))];

	// Publish aliases first. Ignore orphan links without a journal.
	function recordId(row:Torrent) {
		const found = new Set<string>();
		for (const id of aliases(row)) {
			for (const candidate of [digest(id),existsSync(aliasFile(id)) ? readFileSync(aliasFile(id),"utf8") : null]) {
				if (!candidate) continue;
				if (!/^[0-9a-f]{64}$/.test(candidate)) throw new Error("invalid import index");
				if (["checked-","","repair-"].some(prefix=>existsSync(path.join(records,prefix+candidate)))) found.add(candidate);
			}
		}
		if (found.size > 1) throw new Error("conflicting import identities");
		return [...found][0] ?? digest(normalizeInfoHash(row.hash));
	}
	const journal = (row: Torrent) => path.join(records,recordId(row));
	return {records,aliases,digest,aliasFile,recordId,journal};
}

function uncertainDispatch(dir:string,row:Torrent) {
	try {
		const file=importRecords(dir).journal(row);
		if (!statEntry(file)) return false;
		const entry=JSON.parse(readFileSync(file,"utf8"));
		return entry.target && !entry.completed && !entry.command && !(entry.acceptedUntil>Date.now());
	} catch { return true; }
}
export function withImportStatus(torrents: Torrent[], dir: string): Torrent[] {
	const {counts,tickets}=queueIndex(torrents);
	return withGrants(()=>queueEntries(torrents).map(row => {
		const ticket = boundTicket(row);
		if (!ticket && !hasImportMarker(row)) return row;
		const ids = identities(row);
		const verified = !!mapped(row) && (!ticket || !tickets.has(ticket)) && ids.length > 0 && ids.every(id => counts.get(id) === 1) && approved(dir,row);
		return {...row,[receiptPresent]:verified && (uncertain(dir,row)||uncertainDispatch(dir,row)) ? "check" as const : verified};
	}));
}

export function finishedDirectDownloadMessage(
  torrent: Torrent & { [receiptPresent]?: boolean|"check" },
  arrName: "Sonarr" | "Radarr",
): string {
  const tags = splitTags(torrent.tags);
  if (torrent[receiptPresent]==="check" || tags.includes(FAILED) && tags.includes(SENT)) {
    return "Download finished. Churn could not confirm the import. Check the library before trying again.";
  }
  if (tags.includes(FAILED)) {
    return `Download finished, but ${arrName} could not import it into the library.`;
  }
	if (torrent[receiptPresent] === false || (boundTicket(torrent) && !torrent[receiptPresent]) || tags.includes(PENDING) || tags.some(tag => tag.startsWith("churn-request-")) ||
			(hasImportMarker(torrent) && !validImportPermission(torrent))) {
		return "Download finished, but Churn has not verified it for import. Check Downloads.";
	}
	if (hasImportMarker(torrent)) {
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

const usableStates = new Set([
	"uploading", "stalledUP", "pausedUP", "stoppedUP", "queuedUP", "checkingUP", "forcedUP",
	"allocating", "downloading", "metaDL", "forcedMetaDL", "pausedDL", "stoppedDL", "queuedDL",
	"stalledDL", "checkingDL", "forcedDL", "checkingResumeData", "moving",
]);

function transferId(value: string | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const id = normalizeInfoHash(value);
	return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id) && !/^0+$/.test(id) ? id : undefined;
}

function confirmedTransfer(torrent: Torrent): boolean {
	return usableStates.has(torrent.state ?? "") &&
		[torrent.hash, torrent.infohash_v1, torrent.infohash_v2].some(transferId);
}

export function queueEntries(value: unknown): Torrent[] {
	if (!Array.isArray(value)) return [];
	return value.filter(t => t && typeof t === "object" &&
		[t.hash, t.infohash_v1, t.infohash_v2, t.state, t.tags, t.name].every(field =>
			field == null || typeof field === "string"));
}

// Count even malformed ticket holders before decoding.
function ticketCount(queue: unknown, ticket: string): number {
	if (!Array.isArray(queue)) return 0;
	return queue.filter(t => typeof t?.tags === "string" && splitTags(t.tags).includes(ticket)).length;
}

// Only explicit aliases disprove a match with a truncated v2 handle.
function aliasConflict(row: Torrent, listing?: string): boolean {
	if (!listing) return false;
	const explicit = transferId(listing.length === 40 ? row.infohash_v1 : row.infohash_v2);
	if (explicit) return explicit !== listing;
	return listing.length === 40 && transferId(row.hash) === listing && !!transferId(row.infohash_v2);
}

function identities(row: Torrent): string[] {
	return [row.hash, row.infohash_v1, row.infohash_v2].map(transferId).filter((id): id is string => !!id);
}

function rawMatches(queue: unknown, hashes: string[]): unknown[] {
	if (!Array.isArray(queue)) return [];
	return queue.filter(t => [t?.hash, t?.infohash_v1, t?.infohash_v2].some(value =>
		typeof value === "string" && hashes.includes(transferId(value) ?? "")));
}

// Recompute the staging permission at dispatch, even after restart.
// Pin both algorithms. Never treat a truncated v2 handle as v1.
const permissionPrefix = "churn-import-v1-";
const commitTag = "churn-verified-v1";
export function boundTicket(row: Torrent): string | undefined {
	const marker = splitTags(row.tags).find(t => t.startsWith(permissionPrefix));
	return marker ? "churn-request-" + marker.slice(permissionPrefix.length + 2, -65) : undefined;
}
function permission(row: Torrent, ticket: string, pinned?: number): string {
	const primary = transferId(row.hash);
	const v2 = transferId(row.infohash_v2) ?? (primary?.length === 64 ? primary : null);
	const v1 = transferId(row.infohash_v1) ?? (!v2 && primary?.length === 40 ? primary : null);
	const metadata = splitTags(row.tags).filter(t => /^churn-(movie|series|user|covers)-/.test(t)).sort();
	// Allow new aliases only while the original identity still matches.
	const mask = pinned ?? ((v1 ? 1 : 0) | (v2 ? 2 : 0));
	const fields = [ticket, primary, row.category, mask & 1 ? v1 : null, mask & 2 ? v2 : null, metadata];
	return permissionPrefix + mask + "-" + ticket.slice("churn-request-".length) + "-" + createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
export function hasImportMarker(row: Torrent): boolean {
	return splitTags(row.tags).some(t => t === DIRECT_IMPORT_TAG || t.startsWith(permissionPrefix));
}
export function validImportPermission(row: Torrent, legacy = true): boolean {
	if([row.save_path,row.content_path].some(v=>v!=null && typeof v!=="string")) return false;
	const tags = splitTags(row.tags);
	const targets = tags.filter(t=>/^churn-(movie|series)-/.test(t));
	// A legacy magnet needs a media tag for dispatch or recovery.
	if (targets.length > 1 || targets.some(t=>!MEDIA_TAG_PATTERN.test(t))) return false;
	for (const [prefix, pattern] of [["churn-user-",OWNER_TAG_PATTERN],["churn-covers-",COVERAGE_TAG_PATTERN]] as const) {
		const values=tags.filter(t=>t.startsWith(prefix));
		if (values.length>1 || values.some(t=>!pattern.test(t))) return false;
	}
	const markers = tags.filter(t => t.startsWith(permissionPrefix));
	if (!markers.length) return legacy && tags.includes(DIRECT_IMPORT_TAG) && !tags.includes(commitTag);
	const mask = Number(markers[0]![permissionPrefix.length]);
	return (!legacy || tags.includes(commitTag)) && markers.length === 1 && mask >= 1 && mask <= 3 &&
		!!boundTicket(row)?.startsWith("churn-request-") && markers[0] === permission(row, boundTicket(row)!, mask);
}

// A commit tag needs a verified, locally named receipt.
const statEntry=(file:string)=>lstatSync(file,{throwIfNoEntry:false});
function receipt(dir: string, marker: string): string {
	return path.join(dir, "verified-imports", createHash("sha256").update(marker).digest("hex"));
}
interface Location { root:string; content?:string }

const provisional=(row:Torrent)=>row.has_metadata===false || row.state==="metaDL" || row.state==="forcedMetaDL";
const validRoot=(root:string)=>typeof root==="string" && path.posix.isAbsolute(root) && path.posix.resolve(root)!=="/" && !root.split("/").includes("..");
function verifiedLocation(row:Torrent, root:string): Location | undefined {
	if(!validRoot(root)) return;
	const expected = path.posix.resolve(root);
	if (!row.save_path || (typeof row.save_path !== "string" || !path.posix.isAbsolute(row.save_path) ||
			path.posix.resolve(row.save_path) !== expected || row.save_path.split("/").includes(".."))) return;
	const content = row.content_path;
	if (!content) return {root:expected};
	if (typeof content !== "string" || !path.posix.isAbsolute(content) || content.split("/").includes("..") ||
			(path.posix.resolve(content) !== expected && !path.posix.resolve(content).startsWith(expected + "/"))) return;
	if (provisional(row)) return {root:expected};
	return {root:expected, content:path.posix.resolve(content)};
}

// Publish immutable receipts and separate late content pins.
function publish(file:string, location:Location|string[]) {
	const staging = file + "." + randomUUID();
	mkdirSync(path.dirname(file), {recursive:true});
	try {
		writeFileSync(staging,JSON.stringify(location),{flag:"wx",mode:0o600,flush:true});
		linkSync(staging,file);
	} finally { rmSync(staging,{force:true}); }
}

function checkLocation(dir:string,row:Torrent,location:Location,pin:boolean) {
	for (const id of [...new Set(identities(row))].sort()) {
		const file = receipt(dir,"identity-"+id);
		const verify = (name:string,content:boolean) => {
			if (!statEntry(name)) {
				if (!pin) return;
				try { publish(name,location); }
				catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
			}
			const saved = JSON.parse(readFileSync(name,"utf8")) as Location;
			if (saved.root !== location.root || (location.content && (content || saved.content) && saved.content !== location.content))
				throw new Error("Import location changed");
		};
		verify(file,false);
		if (location.content) verify(file+".content",true);
	}
}
function approve(dir:string, marker:string, location:Location,row:Torrent) {
	checkLocation(dir,row,location,true);
	publish(receipt(dir,marker),location);
}

// Only the first complete queue can grant legacy permissions.
const legacyFile = (dir:string) => path.join(dir,"verified-imports","legacy-v1.json");
function readGrants(dir:string) {
	const data=JSON.parse(readFileSync(legacyFile(dir),"utf8"));
	if(!Array.isArray(data)) throw Error("Invalid legacy snapshot");
	const keys=new Set<string>();
	const aliases=new Map<string,string>();
	for(const key of data){
		if(typeof key!=="string") throw Error("Invalid grant");
		keys.add(key);
		if(key.startsWith("infohash_")){
			const prefix=key.slice(0,key.lastIndexOf(":")+1);
			if(aliases.has(prefix)&&aliases.get(prefix)!==key) throw Error("Conflicting alias");
			aliases.set(prefix,key);
		}
	}
	return {keys,aliases};
}
const snapshots=new AsyncLocalStorage<Map<string,ReturnType<typeof readGrants>>>();
export function withGrants<T>(run:()=>T){return snapshots.run(new Map(),run);}
const legacyGrants=(dir:string)=>grantIndex(dir).keys;
function grantIndex(dir:string){
	const index=snapshots.getStore();
	const value=index?.get(dir)??readGrants(dir);
	index?.set(dir,value);
	return value;
}
function legacyKey(row:Torrent) {
	const location=verifiedLocation(row,row.save_path ?? "");
	return createHash("sha256").update(JSON.stringify([transferId(row.hash),LEGACY_DIRECT_CATEGORIES[row.category ?? ""] ?? row.category,
		location?.root ?? row.save_path, location ? location.content : row.content_path,importMetadata(row)])).digest("hex");
}
export const failureReceipt=(dir:string,row:Torrent)=>receipt(dir,"failed-"+legacyKey(row));
export async function snapshot(dir:string,rows:Torrent[],root?:()=>Promise<string>){
	observeDownloads(dir,rows,(await import("./qbittorrent-activity.js")).isActiveTorrent);
	if(!statEntry(legacyFile(dir))) migrateLegacyImports(dir,rows,true,queueEntries(rows).some(isDirectDownloadTorrent)?await root?.():undefined);
}
export function migrateLegacyImports(dir:string,rows:Torrent[],initialOnly=false,root=DEFAULT_DOWNLOAD_ROOT) {
	const file = legacyFile(dir);
	if (statEntry(file)) {
		if(initialOnly) return;
		for(const row of queueEntries(rows)) {
			if(boundTicket(row) || !isDirectDownloadTorrent(row) ||
				!splitTags(row.tags).some(t=>t===SENT||t===FAILED)) continue;
			if(!splitTags(row.tags).includes(SENT) && statEntry(failureReceipt(dir,row))) continue;
			const digest=createHash("sha256").update(transferId(row.hash) ?? "").digest("hex");
			if(statEntry(path.join(dir,"import-journal",digest))) continue;
			markUncertain(dir,row);
		}
		return;
	}
	if (!validRoot(root) || !Array.isArray(rows) || queueEntries(rows).length !== rows.length ||
			rows.some(row=>row.tags==null && (!row.hash||Object.hasOwn(LEGACY_DIRECT_CATEGORIES,row.category??"")||row.category===DIRECT_TV_CATEGORY||row.category===DIRECT_MOVIE_CATEGORY) || isDirectDownloadTorrent(row) && hasImportMarker(row) && !boundTicket(row) && [row.hash,row.category,row.save_path].some(x=>x==null||typeof x==="string"&&!x.trim())))
		throw new ApiError(503,"queue_unavailable","Incomplete migration snapshot. Retry when Downloads is available.");
	const {counts}=queueIndex(rows);
	const grants = rows.filter(isDirectDownloadTorrent).flatMap(row => {
		const tags = splitTags(row.tags);
		const prefix = tags.includes(SENT) ? "sent:" : tags.includes(FAILED) ? "failed:" : "";
		const pending=prefix ? identities(row).map(id=>"uncertain:"+id) : [];
		const cat=LEGACY_DIRECT_CATEGORIES[row.category??""]??row.category;
		if(!transferId(row.hash)||!(cat===DIRECT_MOVIE_CATEGORY||cat===DIRECT_TV_CATEGORY)||![cat,cat.slice(6)].some(c=>verifiedLocation(row,path.posix.join(root,c)))||
			boundTicket(row) || !validImportPermission(row) || identities(row).some(id=>counts.get(id)!==1) ||
			 tags.some(t=>t===PENDING || t.startsWith("churn-request-"))) return pending;
		const known = (["infohash_v1","infohash_v2"] as const).flatMap(field=>
			transferId(row[field]) ? [field+":"+transferId(row.hash)+":"+transferId(row[field])] : []);
		const grants=mapped(row,cat) ? identities(row).map(id=>"granted:"+id) : [];
		return [...known,...grants,prefix+legacyKey(row),...pending];
	});
	try { publish(file,grants); }
	catch(error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export function markUncertain(dir:string,row:Torrent) {
	for(const id of identities(row)) {
		const name=receipt(dir,"prior-"+id);
		if(!statEntry(name)) publish(name,[id]);
	}
}

export function legacyOutstanding(dir:string,row:Torrent,all=false) {
	const grants = legacyGrants(dir);
	return identities(row)[all?"every":"some"](id=>grants.has("uncertain:"+id)||!!statEntry(receipt(dir,"prior-"+id)));
}

function recovery(dir:string,row:Torrent,pin:boolean) {
	const media=parseMediaDownloadTag(row.tags);
	const id=transferId(row.hash), v2=transferId(row.infohash_v2);
	if(!id || !media || row.category!==directDownloadCategory(media.kind)) return false;
	if(aliasConflict(row,id) && (transferId(row.infohash_v1) || !v2?.startsWith(id))) return false;
	const location=verifiedLocation(row,row.save_path??"");
	if(!location?.content) return false;
	checkLocation(dir,row,location,pin);
	for(const field of ["infohash_v1","infohash_v2"] as const) {
		const file=receipt(dir,field+"-"+legacyKey(row)), id=transferId(row[field]);
		if(statEntry(file)) {
			if(!id || JSON.parse(readFileSync(file,"utf8"))[0]!==id) return false;
		} else if(pin && id) publish(file,[id]);
	}
	return true;
}
export function canRecoverLegacy(dir:string,row:Torrent,root=DEFAULT_DOWNLOAD_ROOT) {
	if(!verifiedLocation(row,path.posix.join(root,row.category??""))) return false;
	const grants=legacyGrants(dir);
	return !boundTicket(row) && legacyOutstanding(dir,row) &&
		!identities(row).some(id=>grants.has("granted:"+id)) && recovery(dir,row,false);
}
export function recordLegacyRetry(dir:string,row:Torrent,late=false) {
	if(late) {
		if(!recovery(dir,row,true)) throw Error("Legacy identity changed");
		publish(receipt(dir,"recovered-"+legacyKey(row)),[legacyKey(row)]);
		return;
	}
	if (boundTicket(row)) return;
	const file = receipt(dir,"retry-"+legacyKey(row));
	if (!statEntry(file)) publish(file,[legacyKey(row)]);
}

export function approved(dir:string, row:Torrent, pin = false, operator=false): boolean {
	const marker = splitTags(row.tags).find(tag => tag.startsWith(permissionPrefix));
	if (!validImportPermission(row)) return false;
	if (!marker) {
		try {
			const id=transferId(row.hash);
			if(!id || (transferId(id.length===40?row.infohash_v1:row.infohash_v2)??id)!==id) return false;
			const {keys:grants,aliases}=grantIndex(dir);
			for (const field of ["infohash_v1","infohash_v2"] as const) {
				const prefix=field+":"+id+":";
				if (aliases.has(prefix) && aliases.get(prefix)!==prefix+transferId(row[field])) return false;
			}
			const granted = (key:string) => {
				const sent = grants.has("sent:"+key);
				if (sent || grants.has("failed:"+key)) {
					if (operator || splitTags(row.tags).includes(sent ? SENT : FAILED)) return true;
					const allowed = receipt(dir,"retry-"+legacyKey(row));
					return statEntry(allowed) !== undefined &&
						JSON.parse(readFileSync(allowed,"utf8"))[0] === legacyKey(row);
				}
				if (grants.has(key)) return true;
				const file = receipt(dir,"backfill-"+key);
				if (!statEntry(file)) return false;
				const [source] = JSON.parse(readFileSync(file,"utf8"));
				return grants.has(source) && readFileSync(receipt(dir,source),"utf8")===JSON.stringify([key]);
			};
			if (granted(legacyKey(row))) return true;
			const recovered=receipt(dir,"recovered-"+legacyKey(row));
			if (statEntry(recovered)) return JSON.parse(readFileSync(recovered,"utf8"))[0]===legacyKey(row) && recovery(dir,row,pin);
			// Pin late metadata under the original save directory.
			const pending = legacyKey({...row,content_path:undefined});
			if (!granted(pending) || !row.save_path) return false;
			const location = verifiedLocation(row,row.save_path);
			if (!location?.content) return false;
			const file = receipt(dir,"legacy-"+pending);
			if (statEntry(file)) return JSON.parse(readFileSync(file,"utf8")).content === location.content;
			if (pin) publish(file,location);
			return true;
		} catch { return false; }
	}
	const tags = splitTags(row.tags);
	if (!isDirectDownloadTorrent(row) || tags.includes(PENDING) ||
			tags.some(tag => tag.startsWith("churn-request-"))) return false;
	try {
		const saved = JSON.parse(readFileSync(receipt(dir,marker),"utf8")) as Location;
		const location = verifiedLocation(row, saved.root);
		if (!location || (saved.content && location.content !== saved.content)) return false;
		checkLocation(dir,row,location,pin);
		if (!saved.content) {
			const file = receipt(dir,marker) + ".content";
			if (statEntry(file)) {
				const pinned = JSON.parse(readFileSync(file,"utf8")) as Location;
				return !!pinned.content && pinned.root === saved.root && pinned.content === location.content;
			}
			if (pin && location.content) publish(file,location);
		}
		return true;
	} catch { return false; }
}

// Recheck even legacy rows after a slow or filtered scan.
export function importMetadata(entry: Torrent): string {
	return splitTags(entry.tags).filter(t => /^churn-(movie|series|user|covers)-/.test(t) ||
		t.startsWith(permissionPrefix) || [DIRECT_DOWNLOAD_TAG, DIRECT_IMPORT_TAG, commitTag].includes(t)).sort().join(",");
}

export function stillAuthorized(row: Torrent, queue: Torrent[], marked = true): boolean {
	const ticket = boundTicket(row);
	if (!Array.isArray(queue) || (ticket && ticketCount(queue, ticket))) return false;
	const hash = transferId(row.hash);
	if (!hash) return false;
	const matches = queueEntries(queue).filter(t => transferId(t.hash) === hash);
	const current = matches[0];
	if (matches.length !== 1 || !current || current.has_metadata===false || !parseMediaDownloadTag(current.tags) || !isDirectDownloadTorrent(current) || !validImportPermission(current) ||
			importMetadata(row) !== importMetadata(current) || current.category !== row.category ||
			current.content_path !== row.content_path || current.save_path !== row.save_path ||
			!["uploading","stalledUP","pausedUP","stoppedUP","queuedUP","forcedUP"].includes(current.state ?? "") || current.progress !== 1 ||
			[row.infohash_v1, row.infohash_v2].map(transferId).some(id =>
				id && (!identities(current).includes(id) || aliasConflict(current, id))) ||
			rawMatches(queue, [...identities(row), ...identities(current)]).length !== 1) return false;
	const tags = splitTags(current.tags);
	return tags.includes(SENT) === marked && !tags.includes(FAILED) &&
		!tags.includes(PENDING) && !tags.some(tag => tag.startsWith("churn-request-"));
}

function matchesStaging(tags: string[], required: string[]): boolean {
	return required.every(tag => tags.includes(tag)) && tags.every(tag =>
		!tag.startsWith("churn-") || required.includes(tag) ||
		tag === commitTag || tag === DIRECT_IMPORT_TAG || tag.startsWith(permissionPrefix) || tag === SENT);
}

function splitTags(tags: string | undefined): string[] {
  return (tags ?? "")
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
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
  if (!url || !/^(?:https?:\/\/|magnet:\?)/i.test(url) || !URL.canParse(url) || /[\r\n]/.test(url)) {
    throw new ApiError(
      409,
      "release_download_unavailable",
      "That result does not include a torrent or magnet URL",
    );
  }

	const advertised = listingId(release.infoHash);
	if (release.infoHash?.trim() && !advertised) {
		throw new ApiError(409, "conflicting_transfer", "This copy has an invalid identifier. Choose another copy.");
	}
	const client = options.client ?? createQbittorrentClient(config.qbittorrent, config.requestTimeoutMs);
  const category = directDownloadCategory(target.kind);
  const savePath = await resolveDownloadPath(client, category);
  const mediaTag = mediaDownloadTag(target.kind, target.arrId);
  const ownerTag = options.actor ? mediaOwnerTag(options.actor.id) : undefined;
  const coversTag = coverageTag(target.coverage);
	const validateExisting = async (torrent: Torrent, locked=false):Promise<Awaited<ReturnType<typeof grabTorrentDirect>>> => {
		const refuse = () => new ApiError(409, "download_needs_attention",
			"This copy is already in Downloads but needs attention. Check it before choosing another copy.");
		const valid = (entry: Torrent, additions: string[]) => {
			const persisted = splitTags(entry.tags);
			const owners = persisted.filter(t => OWNER_TAG_PATTERN.test(t));
			const expected = [DIRECT_DOWNLOAD_TAG, mediaTag, ...owners, ...(coversTag ? [coversTag] : [])];
			return entry.category === category && transferId(entry.hash) && confirmedTransfer(entry) &&
				owners.length <= 1 && (!ownerTag || owners.length === 1 || additions.includes(ownerTag)) &&
				matchesStaging([...persisted, ...additions], expected.concat(additions.filter(t => OWNER_TAG_PATTERN.test(t)))) &&
				validImportPermission(entry);
    };
		const missing = /^magnet:/i.test(url) ? missingTags(torrent, mediaTag, ownerTag, coversTag) : [];
		// Missing markers cannot authorize changing ownership or coverage.
		if (missing.length && ((hasOwnerTag(torrent.tags) && (!ownerTag || !splitTags(torrent.tags).includes(ownerTag))) || parseMediaDownloadTag(torrent.tags) ||
				splitTags(torrent.tags).some(t => t.startsWith(permissionPrefix) || t === SENT))) throw refuse();
		const known=approved(config.stateDir,torrent);
		if (!hasImportMarker(torrent) || (!known && missing.length) || uncertain(config.stateDir,torrent)) throw refuse();
		if (!valid(torrent, missing)) throw refuse();
		const sent=splitTags(torrent.tags).includes(SENT);
		if (sent || known && !missing.length) {
			const {createDirectImporter}=await import("./direct-import.js");
			if(!known || missing.length || sent && splitTags(torrent.tags).find(t=>OWNER_TAG_PATTERN.test(t))!==ownerTag || sent && !stillAuthorized(torrent,await client.getTorrents()) ||
				!createDirectImporter(config).recheck(torrent)) throw refuse();
		} else {
			const hash = transferId(torrent.hash)!;
			if (!locked) {
				const guard=claim(config.stateDir,"bind-"+hash);
				if (!guard) throw refuse();
				try {
					const fresh=await findExistingTorrent(client,release,false,config.stateDir);
					if (!fresh || transferId(fresh.hash)!==hash) throw refuse();
					return await validateExisting(fresh,true);
				} finally { guard.close(); }
			}
			const dir=config.stateDir,grants=legacyGrants(dir);
			const bare=legacyKey({...torrent,content_path:undefined});
			const intent=(key:string)=>receipt(dir,"backfill-"+key);
			let key=legacyKey({...torrent,tags:[...splitTags(torrent.tags),...missing].join(",")});
			if(!known&&!statEntry(intent(key))) key=bare;
			const pending=intent(key);
			if(!known&&!statEntry(pending)) throw refuse();
			const source=known?(grants.has(legacyKey(torrent))?legacyKey(torrent):bare):JSON.parse(readFileSync(pending,"utf8"))[0];
			const binding=receipt(dir,source);
			if(!grants.has(source)||statEntry(binding)) throw refuse();
			if(!statEntry(pending)) publish(pending,[source]);
			if(known) await client.addTags([hash],missing).catch(()=>{});
			const updated=await findExistingTorrent(client,release,false);
			if(!updated||!valid(updated,[])||![legacyKey(updated),legacyKey({...updated,content_path:undefined})].includes(key)) throw refuse();
			publish(binding,[key]);
			if(!approved(dir,updated)) throw refuse();
		}
		return { title:release.title?.trim() || target.title,savePath,alreadyDownloading:true,
			otherOwner:!!ownerTag && splitTags(torrent.tags).some(t=>OWNER_TAG_PATTERN.test(t)&&t!==ownerTag) };
	};
	const existing = await findExistingTorrent(client, release, false, config.stateDir);
	if (existing) return validateExisting(existing);

	const magnet = /^magnet:/i.test(url);
	const topics = magnet ? new URL(url).searchParams.getAll("xt").map(magnetTopic) : [];
	const ticket = REQUEST_TAG_PREFIX + randomUUID();
	const requestTags = [
		DIRECT_DOWNLOAD_TAG, PENDING, mediaTag,
		...(ownerTag ? [ownerTag] : []),
		...(coversTag ? [coversTag] : []),
		ticket,
	];
	let needsReconciliation = false;
	let added: string | null | undefined;
	let ambiguous = false;
	const observedIDs = new Map<string, string>();
	const supplied = [...topics, advertised].filter((id): id is string => !!id);
	let authorizedHash: string | undefined;
	let transitionAttempted = false;
	let pinnedContent: string | undefined;
	const identify = (queue: unknown) => {
		if (ambiguous || added === null) return undefined;
		const known = added ? [...supplied, added] : supplied;
		if (rawMatches(queue, known).length > 1) {
			ambiguous = true;
			return undefined;
		}
		const holders = ticketCount(queue, ticket);
		if (holders > 1) {
			ambiguous = true;
			return undefined;
		}
		if (holders === 0 && !transitionAttempted) return undefined;
		// Check all known aliases before excluding malformed rows.
		if (Array.isArray(queue)) {
			const raw = queue.find(t => holders
				? typeof t?.tags === "string" && splitTags(t.tags).includes(ticket)
				: typeof t?.hash === "string" && transferId(t.hash) === authorizedHash);
			for (const field of ["hash", "infohash_v1", "infohash_v2"]) {
				const seen = typeof raw?.[field] === "string" ? transferId(raw[field]) : undefined;
				if (raw && observedIDs.has(field) && observedIDs.get(field) !== seen) ambiguous = true;
				if (seen) observedIDs.set(field, seen);
			}
			for (const id of supplied) {
				const alias = observedIDs.get(id.length === 40 ? "infohash_v1" : "infohash_v2");
				if (alias && alias !== id) ambiguous = true;
			}
			if (rawMatches(queue, [...known, ...observedIDs.values()]).length > 1) ambiguous = true;
			if (ambiguous) return undefined;
		}
		const entries = queueEntries(queue);
		// A URL needs ticket verification.
		const candidates = entries.filter(t => holders ? splitTags(t.tags).includes(ticket) :
			transitionAttempted && transferId(t.hash) === authorizedHash);
		if (candidates.length !== 1) return undefined;
		const exact = candidates[0]!;
		if (!exact.save_path) return;
		const location = verifiedLocation(exact,savePath);
		if (!location || (pinnedContent && pinnedContent !== location.content)) { ambiguous = true; return undefined; }
		pinnedContent = location.content;
		if (exact.category !== category) return undefined;
		const tags = splitTags(exact.tags);
		const hash = transferId(exact.hash);
		if (!hash) return undefined;
		if (authorizedHash && hash !== authorizedHash) {
			ambiguous = true;
			return undefined;
		}
		const staged = tags.includes(PENDING) || holders === 1;
		if ((staged && tags.includes(commitTag)) || tags.includes(SENT)) return undefined;
		const markers = tags.filter(t => t.startsWith(permissionPrefix));
		const strengthening = transitionAttempted && !staged && !tags.includes(commitTag) &&
			hash === authorizedHash && markers.length === 2 && new Set(markers).size === 2 &&
			markers.includes(permission(exact,ticket)) &&
			markers.every(marker => [1,2,3].some(mask=>marker===permission(exact,ticket,mask)));
		if (!strengthening && hasImportMarker(exact) && (!validImportPermission(exact, false) || boundTicket(exact) !== ticket)) return undefined;
		if (!strengthening && transitionAttempted && (!validImportPermission(exact, false) || hash !== authorizedHash)) return undefined;
		const required = transitionAttempted ? requestTags.filter(t =>
			(t !== PENDING && t !== ticket) || tags.includes(t)) : requestTags;
		if (!matchesStaging(tags, required)) return undefined;
		const ids = [exact.hash, exact.infohash_v1, exact.infohash_v2].map(transferId);
		if (aliasConflict(exact, advertised) || topics.some(topic => aliasConflict(exact, topic))) {
			ambiguous = true;
			return undefined;
		}
		if (topics.some(topic => !topic || !ids.includes(topic)) ||
				(advertised && !ids.includes(advertised)) || (added && !ids.includes(added))) return undefined;
		if (rawMatches(queue, ids.filter((id): id is string => !!id)).length !== 1) {
			ambiguous = true;
			return undefined;
		}
		return confirmedTransfer(exact) ? exact : undefined;
	};
	let enabled = false;

	const enableImport = async (transfer: Torrent, timeout = 1200) => {

		// Lost tags never grant access.
		const hash = transferId(transfer.hash);
		if (!hash || timeout <= 0 || options.signal?.aborted) return false;
		const lock=claim(config.stateDir,"bind-"+hash);
		if(!lock) return false;
		try {
			const clock = options.monotonic ?? (() => performance.now());
			const end = clock() + Math.min(timeout, 1200, config.requestTimeoutMs);
			const budget = () => {
				const left = Math.floor(end - clock());
				if (left <= 0 || options.signal?.aborted) throw new Error("Confirmation deadline reached");
				return left;
			};
			const fresh=identify(await client.getTorrents(budget()));
			if(!fresh || transferId(fresh.hash)!==hash) return false;
			transfer=fresh;
			const tags=splitTags(transfer.tags);
			const published=()=>statEntry(receipt(config.stateDir,permission(transfer,ticket)));
			if(published()) return false;
			let latest = transfer;
			const verify = async (staged: boolean, committed = false) => {
				const current = identify(await client.getTorrents(budget()));
				if (!current || transferId(current.hash) !== hash) return false;
				if (accounted(current)) releaseStorage();
				if (clock() > end || options.signal?.aborted) return false;
				latest = current;
				const observed = splitTags(current.tags);
				return (observed.includes(PENDING) || observed.includes(ticket)) === staged &&
					validImportPermission(current, committed);
			};
			authorizedHash = hash;
			if (tags.includes(PENDING) || tags.includes(ticket)) {
				if (!validImportPermission(transfer, false)) {
					await client.addTags([hash], [permission(transfer, ticket)], budget());
					if (!await verify(true)) return false;
				}
				const timeLeft = budget();
				transitionAttempted = true;
				await client.removeTags([hash], [PENDING, ticket].filter(tag => tags.includes(tag)), timeLeft);
				if (!await verify(false)) return false;
			}
			// Recheck the queue after unstaging before committing.
			if (!tags.includes(commitTag)) {
				// Bind any newly disclosed hybrid alias before dispatch.
				const full = permission(latest, ticket);
				const previous = splitTags(latest.tags).filter(t => t.startsWith(permissionPrefix));
				if (!previous.includes(full) || previous.length > 1) {
					if (!previous.includes(full)) await client.addTags([hash], [full], budget());
					await client.removeTags([hash], previous.filter(marker=>marker!==full), budget());
					if (!await verify(false) || !splitTags(latest.tags).includes(full)) return false;
				}
				let committed = false;
				try {
					await client.addTags([hash], [commitTag], budget());
					committed = await verify(false, true) && splitTags(latest.tags).includes(permission(latest, ticket));
					if (!committed) return false;
				} finally {
					if (!committed && !published()) await client.removeTags([hash], [commitTag], 500).catch(() => {});
				}
			}
			if (!validImportPermission(latest) || !splitTags(latest.tags).includes(permission(latest, ticket))) return false;
			approve(config.stateDir, permission(latest, ticket), verifiedLocation(latest,savePath)!,latest);
			enabled = true;
			return true;
		} catch {
			return false;
		} finally { lock.close(); }
	};
	// Avoid a tag-parser import cycle.
	const {isActiveTorrent} = await import("./qbittorrent-activity.js");
	const accounted = (t: Torrent) => {
		if (!options.quota || !ownerTag || bytes <= 0) return true;
		const tags = splitTags(t.tags);
		if (!tags.includes(ownerTag) || typeof t.size !== "number" || !Number.isFinite(t.size) || t.size <= 0) return false;
		return isActiveTorrent(t) || importedTicket(config.stateDir,t,ticket);
	};
	const charged = (queue: unknown) => queueEntries(queue).some(t =>
		(splitTags(t.tags).includes(ticket) || (enabled && transferId(t.hash) === authorizedHash)) && [t.hash, t.infohash_v1, t.infohash_v2].some(transferId) && accounted(t));
	let released = false;
	const releaseStorage = () => {
		if (!released && options.quota && options.actor) options.quota.release(options.actor.id, bytes, ticket);
		released = true;
	};
  const bytes = release.size ?? 0;
  if (options.quota && options.actor) {
    await options.quota.reserve(options.actor, bytes, ticket);
  }
  try {
    // qBittorrent creates a missing category on add as well; creating it
    // first just makes that explicit, so a failure here must not stop the grab.
    await client.ensureCategory(category).catch(() => undefined);
		// HTTP acceptance precedes fetching. Correlate by tag even without a hash.
		const result = await client.addTorrent({
      url,
      savePath,
      category,
      tags: requestTags,
      // The torrent downloads and seeds in the download folder, like an arr
      // grab. Once it finishes, churn has the arr import a copy into the
      // library (direct-import.ts), so the library file can be renamed,
      // upgraded or repackaged while the torrent keeps seeding.
      contentLayout: "Original",
      autoTMM: false,
		}).catch(error => {
			// Check the ticket on response loss.
			if (error instanceof ApiError) throw error;
			if (error instanceof UpstreamError && error.kind === "invalid_response") {
				added = null;
				needsReconciliation = true;
				throw new ApiError(502, "download_unconfirmed",
					"Churn couldn’t confirm this download. Check Downloads before trying another copy.");
			}
			if (refusedAdd(error)) throw error;
			return undefined;
    });
		{
			if (result && result.failed > 0 && !result.added && !result.pending) {
				throw new UpstreamError("qbittorrent", "http", "qBittorrent rejected that torrent");
			}
			// Undefined means absent, null means invalid or contradictory.
			if (result && (result.added + result.pending !== 1 || result.failed !== 0)) {
				added = null;
			} else if (result && result.torrentIds.length > 0) {
				added = result.torrentIds.length === 1 ? transferId(result.torrentIds[0]) ?? null : null;
			}
			const pause = options.pause ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
			const now = options.monotonic ?? (() => performance.now());
			const deadline = now() + 6500;
			let found = false;
			for (const delay of [0, 250, 500, 1000, 1000, 1000, 1000, 1500]) {
				const budget = Math.floor(deadline - now());
				if (budget <= 0) break;
				const wait = Math.min(delay, Math.max(0, budget - 500));
				if (wait) await pause(wait);
				let queue: Torrent[];
				try {
					const left = Math.floor(deadline - now());
					if (left <= 0) break;
					queue = await client.getTorrents(Math.min(left, 1200, config.requestTimeoutMs));
				} catch {
					continue;
				}
				if (charged(queue)) releaseStorage();
				const exact = identify(queue);
				if (exact && await enableImport(exact, Math.floor(deadline - now()))) {
					needsReconciliation = !released;
					found = true;
					break;
				}
			}
			if (!found) needsReconciliation = true;
			if (!found) throw new ApiError(502, "download_unconfirmed",
				"Churn couldn’t confirm this download. Check Downloads before trying another copy.");
		}
  } catch (error) {
		if (error instanceof ApiError && error.code === "download_unconfirmed") throw error;
		// Only magnets identify content after a rejected add.
		if (!magnet || !(error instanceof UpstreamError) || error.kind !== "http") throw directGrabError(error);
    // qBittorrent reports a duplicate add as a failure. Re-check after the
    // failed add so a double click still behaves like the first click.
    const current = await findExistingTorrent(client, release, true);
    if (current) return await validateExisting(current);
    throw directGrabError(error);
  } finally {
		const cleanup = async () => {
			if (!needsReconciliation) releaseStorage();
			// Keep tickets on uncertain transfers.
			if (!enabled || ambiguous || options.signal?.aborted) return;
			const raw = await client.getTorrents(Math.min(1200, config.requestTimeoutMs)).catch(() => undefined);
			if (!Array.isArray(raw) || ticketCount(raw, ticket) !== 0) return;
			if (!options.signal?.aborted) await client.deleteRequestTag(ticket).catch(() => {
				console.warn("qBittorrent request tag cleanup failed");
			});
		};
		if (needsReconciliation) {
			// Unresolved reservations survive the bounded checks. Never resubmit a pending URL.
			const reconcile = async () => {
				try {
					const pause = options.pause ?? (async (ms: number) => {
						const { setTimeout } = await import("node:timers/promises");
						await setTimeout(ms, undefined, { signal: options.signal }).catch(error => {
							if (!options.signal?.aborted) throw error;
						});
					});
					for (const delay of [2000, 5000, 10000, 20000, 30000]) {
						if (options.signal?.aborted) return;
						await pause(delay);
						if (options.signal?.aborted) return;
						const queue = await client.getTorrents(Math.min(1200, config.requestTimeoutMs)).catch(() => []);
						// Even conflicting IDs may count against quota.
						if (options.signal?.aborted) return;
						const exact = !enabled && identify(queue);
						if (charged(queue)) releaseStorage();
						if (exact && await enableImport(exact)) await options.onLateConfirmation?.();
						if (released && enabled) break;
					}
				} finally {
					await cleanup();
				}
			};
			if (options.deferCleanup) options.deferCleanup(reconcile);
			else void reconcile().catch(() => console.warn("qBittorrent request reconciliation failed"));
		} else {
			await cleanup();
    }
  }

  return {
    title: release.title?.trim() || target.title,
    savePath,
    alreadyDownloading: false,
  };
}

/** Tags this torrent lacks; an owner tag is only added when none is present. */
function missingTags(
  torrent: Torrent,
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

function listingId(value?: string): string | undefined {
	const normalized = normalizeInfoHash(value);
	return transferId(normalized) ?? magnetTopic("urn:btih:" + normalized);
}

function magnetTopic(topic: string): string | undefined {
	if (/^urn:btmh:1220[0-9a-f]{64}$/i.test(topic)) return transferId(topic.slice(-64));
	if (!/^urn:btih:/i.test(topic)) return undefined;
	const digest = topic.slice(9);
	if (!/^[a-z2-7]{32}$/i.test(digest)) return digest.length === 40 ? transferId(digest) : undefined;
	// BTIH is 20 bytes.
	const bits = [...digest.toUpperCase()].map(c =>
		"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
	return transferId(bits.match(/.{8}/g)?.map(byte => parseInt(byte, 2).toString(16).padStart(2, "0")).join(""));
}

async function findExistingTorrent(
  client: GrabClient,
  release: DirectReleaseSource,
  allowTitleMatch: boolean,
	migrationDir?:string,
): Promise<Torrent | undefined> {
	const source = directDownloadSource(release) ?? "";
	const magnet = /^magnet:/i.test(source);
	const advertised = listingId(release.infoHash);
	const topics = magnet ? new URL(source).searchParams.getAll("xt") : [];
	const hashes = topics.map(magnetTopic).filter((id): id is string => !!id);
	if (!topics.length) {
		const id = transferId(advertised);
		if (id) hashes.push(id);
	}
	const conflict = () => new ApiError(409, "conflicting_transfer", "This copy has conflicting identifiers. Choose another copy.");
	if (magnet && (!/^magnet:\?/i.test(source) || !topics.length || !hashes.length ||
			topics.some(topic => !magnetTopic(topic)))) throw conflict();
	const listing = transferId(advertised);
	if (magnet && listing && hashes.some(id => id.length === listing.length && id !== listing)) throw conflict();
	if (new Set(hashes).size !== new Set(hashes.map(id => id.length)).size) throw conflict();
	let raw: unknown;
  try {
    raw = await client.getTorrents();
  } catch {
    if (migrationDir) throw new ApiError(503,"queue_unavailable","Cannot verify Downloads right now.");
    return undefined;
  }
  if (migrationDir) {
    if (!Array.isArray(raw)) throw new ApiError(503,"queue_unavailable","Cannot verify Downloads right now.");
    await snapshot(migrationDir,raw,client.getDefaultSavePath);
  }

	const torrents = queueEntries(raw);
	const unique = (match?:Torrent) => {
		const ticket = match && boundTicket(match);
		if (ticket && ticketCount(raw,ticket)) throw conflict();
		return match;
	};
	if (hashes.length) {
		const matches = torrents.filter(t => {
			const ids = [t.hash, t.infohash_v1, t.infohash_v2].map(transferId);
			return hashes.some(hash => ids.includes(hash));
		});
		const supplied = listing ? [...hashes, listing] : hashes;
		if (matches.length > 1 || rawMatches(raw, supplied).length !== matches.length) throw conflict();
		const match = matches[0];
		if (match && (rawMatches(raw, identities(match)).length !== 1 || aliasConflict(match, listing) ||
				hashes.some(hash => aliasConflict(match, hash)))) throw conflict();
		if (match && supplied.length > 1) {
			const ids = [match.hash, match.infohash_v1, match.infohash_v2].map(transferId);
			if (!supplied.every(hash => ids.includes(hash))) throw conflict();
		}
		return unique(match);
  }
  if (!allowTitleMatch || topics.length) return undefined;
  const wantedTitle = normalizeTitle(release.title);
  if (wantedTitle.length < 16) {
    return undefined;
  }
  return unique(torrents.find((torrent) => normalizeTitle(torrent.name) === wantedTitle));
}

function normalizeTitle(value: string | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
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
  torrents: Torrent[],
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

/** Explicit operator recovery after a restart. The expected content ID must
 * come from the original provider, not the unverified queue entry. */
export async function recoverPendingImport(
	client: Pick<GrabClient, "getTorrents" | "addTags" | "removeTags"> & Partial<Pick<GrabClient, "deleteRequestTag" | "getDefaultSavePath">>,
	expected: { hash: string; media: string; owner: string; coverage: string },
	stateDir: string,
): Promise<void> {
	const id = transferId(expected.hash);
	const media = parseMediaDownloadTag(expected.media);
	const refused = () => new Error("Cannot verify this pending import. No authorization granted.");
	if (!id || !media || !MEDIA_TAG_PATTERN.test(expected.media) || (expected.owner !== "-" && !OWNER_TAG_PATTERN.test(expected.owner)) ||
			(expected.coverage !== "-" && !COVERAGE_TAG_PATTERN.test(expected.coverage))) throw refused();
	const primary=transferId(queueEntries(rawMatches(await client.getTorrents(),[id]))[0]?.hash);
	const lock=primary && claim(stateDir,"bind-"+primary);
	if(!lock) throw refused();
	try {
	const raw = await client.getTorrents();
	await snapshot(stateDir,raw,client.getDefaultSavePath);
	const queue = queueEntries(raw);
	const matches = queue.filter(t => [t.hash, t.infohash_v1, t.infohash_v2].some(h => transferId(h) === id));
	const one = matches[0];
	if (rawMatches(raw, [id]).length !== 1 || matches.length !== 1 || !one || aliasConflict(one, id) || !confirmedTransfer(one) ||
			one.category !== directDownloadCategory(media.kind)) throw refused();
	const base = client.getDefaultSavePath ? (await client.getDefaultSavePath()).trim() : DEFAULT_DOWNLOAD_ROOT;
	if (!path.posix.isAbsolute(base) || base.split("/").includes("..")) throw refused();
	const root = path.posix.join(base, directDownloadCategory(media.kind));
	const location = verifiedLocation(one,root);
	if (!location) throw refused();
	try { checkLocation(stateDir,one,location,false); } catch { throw refused(); }
	const hash = transferId(one.hash);
	const tags = splitTags(one.tags);
	const tickets = tags.filter(tag => tag.startsWith("churn-request-"));
	if (!hash || hash!==primary || rawMatches(raw, identities(one)).length !== 1 || tickets.length > 1 ||
			(tickets.length && ticketCount(raw, tickets[0]!) !== 1)) throw refused();
	const original = boundTicket(one);
	if (original && (tickets.length ? tickets[0] !== original : ticketCount(raw, original))) throw refused();
	const binding = original ?? tickets[0] ?? "churn-request-" + randomUUID();
	const replacement = permission(one, binding);
	const prior = tags.filter(t => t.startsWith(permissionPrefix));
	// Interrupted expansion can leave two bindings on one ticket.
	const resumable = prior.length === 2 && prior.includes(replacement) && new Set(prior).size === 2 &&
		prior.every(marker => [1, 2, 3].some(mask => marker === permission(one, binding, mask)));
	const required = [DIRECT_DOWNLOAD_TAG, expected.media, ...tickets];
	if (tags.includes(PENDING)) required.push(PENDING);
	else if (!tickets.length && !resumable && !validImportPermission(one, false)) {
		// Bind only omitted transfers. Preserve all startup grants.
		if (prior.length || !validImportPermission(one) || approved(stateDir,one) ||
				legacyOutstanding(stateDir,one) || !location.content ||
				identities(one).some(id=>legacyGrants(stateDir).has("granted:"+id))) throw refused();
		required.push(DIRECT_IMPORT_TAG);
	}
	// Never move a transfer or replace even an unreadable receipt.
	for (const marker of new Set([...prior,replacement])) {
		if (statEntry(receipt(stateDir,marker)) || statEntry(receipt(stateDir,marker)+".content")) throw refused();
	}
	if (tags.includes(commitTag) && !validImportPermission(one)) throw refused();
	if (expected.owner !== "-") required.push(expected.owner);
	if (expected.coverage !== "-") required.push(expected.coverage);
	if (!matchesStaging(tags, required) || tags.includes(SENT)) throw refused();
	const pinned = new Map<string, string>();
	const stable = (row: Torrent) => {
		for (const field of ["hash", "infohash_v1", "infohash_v2"] as const) {
			const observed = transferId(row[field]);
			if (pinned.has(field) && pinned.get(field) !== observed) throw refused();
			if (observed) pinned.set(field, observed);
		}
	};
	stable(one);
	const verify = async (staged: boolean, committed = false, rollback = false) => {
		const snapshot = await client.getTorrents();
		if (ticketCount(snapshot, binding) !== (staged ? tickets.length : 0)) throw refused();
		const rows = queueEntries(snapshot).filter(t =>
			[t.hash, t.infohash_v1, t.infohash_v2].some(h => transferId(h) === id || transferId(h) === hash));
		const current = rows[0];
		if (rows.length !== 1 || !current || aliasConflict(current, id) || rawMatches(snapshot, [...identities(one), ...identities(current)]).length !== 1 || transferId(current.hash) !== hash ||
				![current.hash, current.infohash_v1, current.infohash_v2].some(h => transferId(h) === id) ||
				!confirmedTransfer(current) || current.category !== one.category) throw refused();
		stable(current);
		const updated = verifiedLocation(current, root);
		if (!updated || (location.content && location.content !== updated.content)) throw refused();
		location.content = updated.content;
		const observed = splitTags(current.tags);
		const wanted = staged ? required : required.filter(t => t !== PENDING && !tickets.includes(t));
		if (observed.includes(commitTag) !== committed || (!rollback && !observed.includes(permission(current, binding))) || !matchesStaging(observed, wanted) || observed.includes(SENT) || !validImportPermission(current, committed)) throw refused();
	};
	if (tags.includes(commitTag)) {
		await client.removeTags([hash], [commitTag]);
		await verify(true, false, true);
	}
	if (prior.length && !resumable && !validImportPermission(one, false)) throw refused();
	if (resumable) {
		await client.removeTags([hash], prior.filter(t => t !== replacement));
		await verify(true);
	} else if (!prior.includes(replacement)) {
		// Replace without committing.
		await client.addTags([hash], [replacement]);
		if (prior.length) await client.removeTags([hash], prior);
		await verify(true);
	}
	try {
		if (tags.includes(PENDING) || tickets.length) await client.removeTags([hash], [PENDING, ...tickets]);
		await verify(false);
		try {
			await client.addTags([hash], [commitTag]);
			await verify(false, true);
			approve(stateDir, replacement, location,one);
		} catch (error) {
			if (!statEntry(receipt(stateDir,replacement))) await client.removeTags([hash], [commitTag]).catch(() => {});
			throw error;
		}
		for (const ticket of tickets) {
			await client.deleteRequestTag?.(ticket).catch(() => console.warn("Recovered request tag cleanup failed"));
		}
	} catch {
		throw new Error("Import authorization may have changed. Check Downloads before retrying.");
	}
	} finally { lock.close(); }
}
