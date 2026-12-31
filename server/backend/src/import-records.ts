import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { identities } from "./transfer-identity.js";
import { normalizeInfoHash, type QbittorrentTorrent as Torrent } from "./upstream/qbittorrent.js";

/** Only one process scans or binds at a time. Undefined when another holds the claim.
 * A crash releases it but keeps the journal. */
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

/** Where the journal of a transfer is, found through any of its hashes. */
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

export const statEntry=(file:string)=>lstatSync(file,{throwIfNoEntry:false});
export function receipt(dir: string, marker: string): string {
	return path.join(dir, "verified-imports", createHash("sha256").update(marker).digest("hex"));
}
export interface Location { root:string; content?:string }

const provisional=(row:Torrent)=>row.has_metadata===false || row.state==="metaDL" || row.state==="forcedMetaDL";
export const validRoot=(root:string)=>typeof root==="string" && path.posix.isAbsolute(root) && path.posix.resolve(root)!=="/" && !root.split("/").includes("..");
export function verifiedLocation(row:Torrent, root:string): Location | undefined {
	if(!validRoot(root)) return;
	const expected = path.posix.resolve(root);
	if (!row.save_path || (typeof row.save_path !== "string" || !path.posix.isAbsolute(row.save_path) ||
			path.posix.resolve(row.save_path) !== expected || row.save_path.split("/").includes(".."))) return;
	const content = row.content_path;
	if (!content) return {root:expected};
	if (typeof content !== "string" || !path.posix.isAbsolute(content) || content.split("/").includes("..")) return;
	const inside = path.posix.resolve(content) === expected || path.posix.resolve(content).startsWith(expected + "/");
	// qBittorrent can keep unfinished files in another folder, or under a longer
	// name, and moves them into place at the end. Only that place is ever pinned.
	if (typeof row.progress === "number" && row.progress < 1 && (!inside || content.endsWith(".!qB"))) return {root:expected};
	if (!inside) return;
	if (provisional(row)) return {root:expected};
	return {root:expected, content:path.posix.resolve(content)};
}

// Publish immutable receipts and separate late content pins.
export function publish(file:string, location:Location|string[]) {
	const staging = file + "." + randomUUID();
	mkdirSync(path.dirname(file), {recursive:true});
	try {
		writeFileSync(staging,JSON.stringify(location),{flag:"wx",mode:0o600,flush:true});
		linkSync(staging,file);
	} finally { rmSync(staging,{force:true}); }
}

export function checkLocation(dir:string,row:Torrent,location:Location,pin:boolean) {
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
