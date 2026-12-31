import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  COVERAGE_TAG_PATTERN,
  DEFAULT_DOWNLOAD_ROOT,
  DIRECT_DOWNLOAD_TAG,
  DIRECT_IMPORT_TAG,
  DIRECT_MOVIE_CATEGORY,
  DIRECT_TV_CATEGORY,
  LEGACY_DIRECT_CATEGORIES,
  MEDIA_TAG_PATTERN,
  OWNER_TAG_PATTERN,
  directDownloadCategory,
  isDirectDownloadTorrent,
  parseMediaDownloadTag,
  DIRECT_IMPORT_FAILED_TAG as FAILED,
  DIRECT_IMPORTED_TAG as SENT,
  DIRECT_PENDING_TAG as PENDING,
} from "./direct-grab.js";
import { ApiError } from "./errors.js";
import { checkLocation, publish, receipt, statEntry, validRoot, verifiedLocation, type Location } from "./import-records.js";
import { aliasConflict, identities, queueEntries, queueIndex, rawMatches, splitTags, ticketCount, transferId } from "./transfer-identity.js";
import type { QbittorrentTorrent as Torrent } from "./upstream/qbittorrent.js";

// Recompute the staging permission at dispatch, even after restart.
// Pin both algorithms. Never treat a truncated v2 handle as v1.
export const permissionPrefix = "churn-import-v1-";
export const commitTag = "churn-verified-v1";
export function boundTicket(row: Torrent): string | undefined {
	const marker = splitTags(row.tags).find(t => t.startsWith(permissionPrefix));
	return marker ? "churn-request-" + marker.slice(permissionPrefix.length + 2, -65) : undefined;
}
export function permission(row: Torrent, ticket: string, pinned?: number): string {
	const primary = transferId(row.hash);
	const v2 = transferId(row.infohash_v2) ?? (primary?.length === 64 ? primary : null);
	const v1 = transferId(row.infohash_v1) ?? (!v2 && primary?.length === 40 ? primary : null);
	const metadata = splitTags(row.tags).filter(t => /^churn-(movie|series|user|covers)-/.test(t)).sort();
	// Allow new aliases only while the original identity still matches.
	const mask = pinned ?? ((v1 ? 1 : 0) | (v2 ? 2 : 0));
	// Not the primary handle: that of a magnet changes once its metadata shows a v2 hash.
	const fields = [ticket, row.category, mask & 1 ? v1 : null, mask & 2 ? v2 : null, metadata];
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
export function approve(dir:string, marker:string, location:Location,row:Torrent) {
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
export const legacyGrants=(dir:string)=>grantIndex(dir).keys;
function grantIndex(dir:string){
	const index=snapshots.getStore();
	const value=index?.get(dir)??readGrants(dir);
	index?.set(dir,value);
	return value;
}
export function legacyKey(row:Torrent) {
	const location=verifiedLocation(row,row.save_path ?? "");
	return createHash("sha256").update(JSON.stringify([transferId(row.hash),LEGACY_DIRECT_CATEGORIES[row.category ?? ""] ?? row.category,
		location?.root ?? row.save_path, location ? location.content : row.content_path,importMetadata(row)])).digest("hex");
}
export const failureReceipt=(dir:string,row:Torrent)=>receipt(dir,"failed-"+legacyKey(row));
export async function snapshot(dir:string,rows:Torrent[],root?:()=>Promise<string>){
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
			rows.some(row=>row.tags==null && (!row.hash||Object.hasOwn(LEGACY_DIRECT_CATEGORIES,row.category??"")||row.category===DIRECT_TV_CATEGORY||row.category===DIRECT_MOVIE_CATEGORY) || isDirectDownloadTorrent(row) && hasImportMarker(row) && !boundTicket(row) && (row.category==null||[row.hash,row.save_path].some(x=>x==null||typeof x==="string"&&!x.trim()))))
		throw new ApiError(503,"queue_unavailable","Incomplete migration snapshot. Retry when Downloads is available.");
	// A category that someone cleared stays blank, so that row alone gets no grant.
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

export function recovery(dir:string,row:Torrent,pin:boolean) {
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

export function mapped(row:Torrent,category=row.category) {
	const media=parseMediaDownloadTag(row.tags);
	return media && directDownloadCategory(media.kind)===category;
}
