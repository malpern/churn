import { unlinkSync } from "node:fs";
import { expect, it } from "vitest";

import {
  approve, approved, boundTicket, commitTag, legacyOutstanding, migrateLegacyImports as migrate, permission,
  recordLegacyRetry, stillAuthorized, validImportPermission, withGrants,
} from "../src/import-permission.js";
import type { QbittorrentTorrent as Torrent } from "../src/upstream/qbittorrent.js";
import { importState } from "./import-state.js";

const HASH = "a".repeat(40);
const V2 = "e".repeat(64);
const TV = "churn-tv";
const VIDEO = "Show.S01E02.1080p.mkv";
const SENT = "churn-imported";
const FAILED = "churn-import-failed";
const TICKET = "churn-request-0123";
const config = () => ({ stateDir: importState() });

/** A finished download from before permissions were versioned. */
const torrent = (fields: Partial<Torrent> = {}): Torrent => ({
  hash: HASH, category: TV, state: "uploading", name: "Show.S01E02.1080p", progress: 1,
  save_path: "/data/churn-tv", content_path: "/data/churn-tv/" + VIDEO, tags: "churn-direct,churn-import,churn-series-3", ...fields,
});
const tagged = (row: Torrent, ...tags: string[]) => ({ ...row, tags: [row.tags, ...tags].join(",") });
/** The same download, confirmed for one request. */
function confirmed(dir: string, fields: Partial<Torrent> = {}) {
  const row = torrent(fields);
  const marker = permission(row, TICKET);
  approve(dir, marker, { root: row.save_path!, content: row.content_path! }, row);
  return tagged(row, marker, commitTag);
}

it.concurrent("a permission holds only for the transfer, title and folder it was given to", context => {
  const dir = importState(context);
  const row = confirmed(dir);
  expect(boundTicket(row)).toBe(TICKET);
  expect(approved(dir, row)).toBe(true);
  const other = importState(context);
  expect(approved(other, row)).toBe(false);
  for (const change of [
    { hash: "b".repeat(40) }, { category: "churn-movies" }, { infohash_v1: "b".repeat(40) },
    { tags: row.tags.replace("series-3", "series-4") }, { tags: row.tags + ",churn-movie-7" },
    { tags: row.tags + ",churn-user-0123456789abcdef" }, { tags: row.tags.replace("," + commitTag, "") },
    { tags: row.tags + ",churn-unverified" }, { tags: row.tags + "," + TICKET },
    { save_path: "/data/other" }, { content_path: "/data/churn-tv/other.mkv" },
  ]) expect(approved(dir, { ...row, ...change }), JSON.stringify(change)).toBe(false);
});

it.concurrent("a later alias keeps the permission only beside the pinned one", context => {
  const row = confirmed(importState(context));
  expect(validImportPermission({ ...row, infohash_v1: HASH, infohash_v2: V2 })).toBe(true);
  expect(validImportPermission({ ...row, infohash_v1: "b".repeat(40), infohash_v2: V2 })).toBe(false);
});

it.concurrent("a magnet keeps its permission when its metadata adds a v2 hash", context => {
  const dir = importState(context);
  const row = { ...confirmed(dir, { infohash_v1: HASH }), hash: V2.slice(0, 40), infohash_v2: V2 };
  expect(approved(dir, row)).toBe(true);
  expect(approved(dir, { ...row, infohash_v1: "b".repeat(40) })).toBe(false);
});

it.concurrent("authorizes only an unchanged, finished and unclaimed queue entry", context => {
  const row = confirmed(importState(context));
  const sent = tagged(row, SENT);
  expect(stillAuthorized(row, [sent])).toBe(true);
  expect(stillAuthorized(row, [row], false)).toBe(true);
  for (const queue of [
    [], [row], [sent, sent], [tagged(sent, FAILED)], [{ ...sent, progress: 0.9 }], [{ ...sent, state: "downloading" }],
    [{ ...sent, content_path: "/data/churn-tv/other.mkv" }], [{ ...sent, has_metadata: false }],
    [sent, { hash: "b".repeat(40), tags: TICKET }], [sent, { infohash_v1: HASH, tags: 5 } as never],
  ]) expect(stillAuthorized(row, queue), JSON.stringify(queue)).toBe(false);
});

it.concurrent("an older download already sent stays blocked until someone allows a retry", context => {
  const dir = importState(context);
  migrate(dir, [tagged(torrent(), SENT)]);
  // Losing the tag does not make it look new.
  expect(legacyOutstanding(dir, torrent())).toBe(true);
  expect(approved(dir, torrent())).toBe(false);
  recordLegacyRetry(dir, torrent());
  expect(approved(dir, torrent())).toBe(true);
  expect(approved(dir, torrent({ content_path: "/data/churn-tv/other.mkv" }))).toBe(false);
});

it.concurrent("grants nothing to a direct download that appears after the first snapshot", context => {
  const dir = importState(context);
  migrate(dir, []);
  migrate(dir, [torrent()]);
  expect(approved(dir, torrent())).toBe(false);
  expect(legacyOutstanding(dir, torrent())).toBe(false);
});

it.each(["metaDL","queuedDL","pausedDL","stoppedDL"])("pins final legacy metadata after %s", async state=>{
	const cfg=config();
	migrate(cfg.stateDir,[torrent({state,has_metadata:false,content_path:state==="metaDL"?"":"/data/churn-tv/tmp"})]);
	expect(approved(cfg.stateDir,torrent(),true)).toBe(true);
	expect(approved(cfg.stateDir,torrent({content_path:"/data/churn-tv/other.mkv"}),true)).toBe(false);
});

it.each(["tv","movies",TV,"churn-movies","old"])("keeps %s grant",c=>{
	const cat=c==="old"?"tv":c,d=importState(),save_path="/data/"+(c==="old"?TV:c.replace("churn-",""));
	const row=torrent({category:cat,save_path,content_path:save_path+"/a"});
	migrate(d,[row]);
	expect(approved(d,{...row,category:cat.endsWith("movies")?"churn-movies":TV})).toBe(true);
});

it("reads grants once",()=>{
	const d=importState(),r=torrent();
	migrate(d,[r]);
	withGrants(()=>{
		expect(approved(d,r)).toBe(true);
		unlinkSync(d+"/verified-imports/legacy-v1.json");
		for(let i=0;i<500;i++) expect(approved(d,r)).toBe(true);
	});
	expect(approved(d,r)).toBe(false);
});

it("retries malformed snapshots",()=>{
	const cfg=config();
	for(const root of ["","x","/","/a/../b"]) expect(()=>migrate(cfg.stateDir,[torrent()],false,root)).toThrow();
	expect(()=>migrate(cfg.stateDir,{} as never)).toThrow();
	migrate(cfg.stateDir,[torrent(),{hash:"b".repeat(40)}]);
	expect(approved(cfg.stateDir,torrent())).toBe(true);
});

it.each(["churn-series-4","churn-movie-7","churn-user-0123456789abcdef,churn-user-abcdef0123456789","churn-covers-s1,churn-covers-s2"])("rejects ambiguous legacy metadata %s",extra=>{
	for(const tags of [torrent().tags+","+extra,extra+","+torrent().tags]){
		const dir=importState(), row=torrent({tags});
		migrate(dir,[row]);
		expect(approved(dir,row)).toBe(false);
	}
});

it("pins legacy aliases",()=>{
	const dir=importState();
	migrate(dir,[torrent({infohash_v2:V2})]);
	expect(approved(dir,torrent({infohash_v2:"f".repeat(64)}))).toBe(false);
	expect(approved(dir,torrent())).toBe(false);
});

it.each(["save_path","content_path","category"])("isolates invalid %s",field=>{
	const dir=importState(),bad=torrent({hash:V2,[field]:123});
	expect(()=>migrate(dir,[bad,torrent({hash:undefined}),torrent()])).toThrow();
	migrate(dir,[bad,torrent()]);
	expect(approved(dir,bad)).toBe(false);
	expect(approved(dir,torrent())).toBe(true);
});

it("grants a download once its unfinished files move into place",()=>{
	const dir=importState();
	migrate(dir,[torrent({content_path:"/data/incomplete/"+VIDEO,progress:0.5,state:"downloading"})]);
	expect(approved(dir,torrent(),true)).toBe(true);
	expect(approved(dir,torrent({content_path:"/data/churn-tv/other.mkv"}),true)).toBe(false);
	expect(approved(dir,torrent({content_path:"/data/incomplete/"+VIDEO}))).toBe(false);
});

it("a cleared category costs only that download its grant",()=>{
	const dir=importState(),other=torrent({hash:"b".repeat(40),category:""});
	migrate(dir,[other,torrent()]);
	expect(approved(dir,other)).toBe(false);
	expect(approved(dir,{...other,category:TV})).toBe(false);
	expect(approved(dir,torrent())).toBe(true);
	expect(()=>migrate(importState(),[torrent({category:undefined})])).toThrow();
});

it("rejects grants inside the library",()=>{
	const d=importState(),r=torrent({save_path:"/library",content_path:"/library/"+VIDEO});
	migrate(d,[r]);
	expect(approved(d,r)).toBe(false);
});
