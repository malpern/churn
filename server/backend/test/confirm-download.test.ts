import { importState } from "./import-state.js";
import Fastify from "fastify";
import { claim, approved, grabTorrentDirect, recoverPendingImport, migrateLegacyImports, directGrabLifetime, withImportStatus, finishedDirectDownloadMessage } from "../src/direct-grab.js";
import { UpstreamError } from "../src/errors.js";
import { awaitsDirectImport } from "../src/direct-import.js";
import { expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";

const alternate = "d".repeat(40);
const hybridId = "a".repeat(64);
const PENDING = "churn-unverified";
const PRIMARY = "b".repeat(40);
const OTHER = "c".repeat(40);
const VERIFIED = "churn-verified-v1";
const SERIES = "churn-series-1";
const TV = "churn-tv";
const ROOT = "/data/churn-tv";
const ACTIVE = "downloading";
const episodeTags = "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1";
async function confirmed(test: ReturnType<typeof scenario>) {
	await expect(test.run()).resolves.toMatchObject({alreadyDownloading:false});
	return test;
}
async function unconfirmed(test: ReturnType<typeof scenario>,code="download_unconfirmed") {
	await expect(test.run()).rejects.toMatchObject({code});
	return test;
}

const magnet="magnet:?xt=urn:btih:";
const hybrid="magnet:?xt=urn:btmh:1220";
const attempt = (mode:string) => scenario(1,1,mode);
const rejected = (mode:string) => unconfirmed(attempt(mode));
function scenario(confirmAt: number, pending = 1, mode = "normal") {
	const is = (...cases:string[]) => cases.includes(mode);
	const deferred: (() => Promise<void>)[] = [];
	const beforeDeletion: number[][] = [];
	const accounting: number[] = [];
	const controller = new AbortController();
	let completed = false;
	let elapsed = 0;
	let polls = 0, lastPoll = -1;
	let verifying = false;
	let adds = 0;
	let tags = "";
	let ticket: string | undefined;
	const removed: string[] = [];
	let lostRemoval = false;
	const mutations: string[][] = [];
	const config = { stateDir: importState(), requestTimeoutMs: 500, qbittorrent: { url: "http://test", apiKey: "fixture" } } as AppConfig;
	// A running installation has already recorded its initial complete queue.
	migrateLegacyImports(config.stateDir, ["b","c","d"].map(c=>({
		hash:c.repeat(40),category:TV,save_path:ROOT,state:ACTIVE,
		tags:episodeTags
	})));
	const existing = {hash:OTHER, state:ACTIVE, category:TV, tags:episodeTags};
	const client = {
		getDefaultSavePath: async () => "/data",
		ensureCategory: async () => {},
		removeTags: async (_hashes: string[], remove: string[]) => {
			mutations.push([..._hashes, ...remove]);
			if (is("hybridRetry") && !lostRemoval && remove.some(tag=>tag.startsWith("churn-import-v1-"))) {
				lostRemoval=true; throw new Error("unavailable");
			}
			if (is("lateTwin") && polls === 1) throw new Error("retry");
			if (is("blocked") || (is("retryEnable") && polls <= 8)) throw new Error("cannot update tags");
			verifying = true;
			if (is("silent")) return;
			if (!_hashes.includes(PRIMARY)) return;
			if (is("partialPending") && polls === 1) remove = [PENDING];
			if (is("partialTicket") && polls === 1) remove = [ticket!];
			tags = tags.split(",").filter(tag => !remove.includes(tag)).join(",");
			if (is("changedMedia")) tags = tags.replace(SERIES, "churn-series-9");
		},
		deleteRequestTag: async (tag: string) => { beforeDeletion.push([...accounting]); removed.push(tag); tags = tags.split(",").filter(t => t !== tag).join(","); if (is("cleanup")) throw new Error("cleanup"); },
		getTorrents: async (timeout = 500) => {
			if (is("shutdown") && verifying) controller.abort();
			if (adds && !verifying && (elapsed!==lastPoll || tags.includes("churn-verified-v1"))) { lastPoll=elapsed; polls++; }
			verifying = false;
			if (is("malformed") && polls >= 8) return {} as never;
			if (mode.startsWith("malformedMatch")) {
				const one = {...existing,hash:PRIMARY};
				const rows = [one, {...one, name: 42 as never}];
				return mode.endsWith("reverse") ? rows.reverse() : rows;
			}
			if (mode.startsWith("existing")) return [{hash: PRIMARY, state: ACTIVE,
				category: is("existingWrong") ? "tv" : TV,
				tags: episodeTags +
					(is("existingExtra") ? ",churn-series-2" : "")}];
			if (is("incomplete")) return [{hash: OTHER, state: ACTIVE, tags: "churn-direct,churn-series-1"}];
			if (mode.startsWith("magnet:conflict")) {
				const rows = ["a", "b"].map(c => ({hash: c.repeat(40), state: ACTIVE}));
				return mode.endsWith("reverse") ? rows.reverse() : rows;
			}
			if (is("magnet:truncated")) return [{hash: OTHER, infohash_v2: "c".repeat(64), state: ACTIVE,
				category: TV, tags: episodeTags}];
			if (is("magnet:noImport")) return [{hash: OTHER, category: TV, state: ACTIVE, tags: "churn-direct,churn-series-1"}];
			if (is("magnet:badV1","magnet:badV2")) return [{hash: OTHER,
					infohash_v1: alternate, infohash_v2: hybridId, category: TV, state: ACTIVE, tags: episodeTags}];
			if (mode.startsWith("magnet:split")) {
				const rows = [{...existing,hash:alternate,infohash_v2:hybridId},
					{hash: OTHER, state: ACTIVE}];
				return mode.endsWith("reverse") ? rows.reverse() : rows;
			}
			if (is("magnet:btmh")) return [{...existing,hash:alternate,infohash_v2:hybridId}];
			if (!adds && is("magnet:zeros")) return [{hash: alternate, infohash_v1: "0".repeat(40), state: "missingFiles"}];
			if (is("magnet:pending")) return [{hash: OTHER, state: ACTIVE, tags: "churn-direct,churn-import,churn-unverified"}];
			if (is("magnet:pendingNew")) return [];
			if (is("magnet:zeros") && adds) return [{hash: PRIMARY, category: TV, save_path:ROOT, size: 42, state: ACTIVE, tags}];
			if (mode.startsWith("magnet:")) return [{hash: OTHER, state: mode.slice(7)}];
			if (adds && is("latency")) {
				elapsed += Math.min(timeout, 100);
				if (timeout < 100) throw new Error("timeout");
			}
			if (adds && is("transient") && polls === 1) { throw new Error("temporary"); }
			if (adds && is("duplicate")) return [{hash: OTHER, state: ACTIVE, tags: SERIES}];
			if (adds && is("race") && polls === 1) return [{hash: OTHER, state: ACTIVE}];
			if (adds && polls >= confirmAt) {
				const state = is("error", "missingFiles") ? mode : ACTIVE;
				const entry = { save_path:is("noPath")?undefined:ROOT, category: is("wrongCategory") || (is("changedCategory") && tags.includes("churn-import")) ? "sonarr" : TV, size: 42, tags: is("untagged") ? "" : tags, state, hash: PRIMARY, name: "Renamed by provider" };
				if (is("provisional")) return [polls === 1 && !tags.includes("churn-import")
					? {...entry, state:"metaDL", size:0, content_path:"/data/churn-tv/Temporary"}
					: {...entry, content_path:"/data/churn-tv/Show.mkv"}];
				if (is("delayMedia") && polls <= 9) return [{ ...entry, tags: tags.replace(SERIES, "") }];
				if (is("extra")) return [{ ...entry, tags: tags + ",churn-series-2" }];
				if (mode.startsWith("omit:")) return [{ ...entry, tags: tags.split(",").filter(t => !t.startsWith(mode.slice(5))).join(",") }];
				if (mode.startsWith("active:")) return [{ ...entry, state: mode.slice(7) }];
				if ((is("meta") || (is("earlySize") && !tags.includes("churn-import"))) && polls === 1) return [{ ...entry, size: 0, state: "metaDL" }];
				if (is("lateTags") && polls === 1) return [{ ...entry, tags: "" }];
				if (is("badTwin") || (is("lateTwin") && polls === 2)) return [entry, {...entry, hash: alternate, name: 2 as never}];
				if (mode.startsWith("hybrid") && tags.includes("churn-import-v1-")) return [{...entry, infohash_v1:PRIMARY, infohash_v2:"d".repeat(64)}];
				if (is("commitTwin") && tags.includes(VERIFIED)) return [entry, {...entry, hash: alternate, tags: ticket!}];
				if (is("secondHolder") && !tags.includes(ticket!)) return [entry, {...entry, hash: alternate, tags: ticket!}];
				if (is("truncated")) return [{...entry, infohash_v2:"b".repeat(64)}];
				if (is("vanished") && polls === 1) return [{...entry, infohash_v1:alternate, tags:tags.replace(SERIES,"")}];
				if (is("lateAlias")) return polls === 1 ? [entry, {...entry, tags: ""}] : [{...entry, infohash_v2:"c".repeat(64)}];
				if (is("swapped") && polls === 1) return [{...entry, hash: alternate, state: 5 as never}];
				if (is("wrongID")) return [{ ...entry, tags, hash: alternate }];
				if (is("two","reverse") || (polls === 1 && mode.startsWith("brief"))) {
					const rows = [entry, { ...entry, hash: alternate }];
					return is("two","brief") ? rows : rows.reverse();
				}
				if (completed || is("complete")) return [{ ...entry, tags: tags + ",churn-imported", state: "uploading", progress: 1 }];
				if (is("lateImported") && !tags.includes(PENDING)) return [{...entry,tags:tags+",churn-imported"}];
				if (is("imported")) return [{ ...entry, tags: tags + ",churn-imported" }];
				if (is("importFailed")) return [{ ...entry, tags: tags + ",churn-import-failed" }];
				if (is("zeroQueue")) return [{ ...entry, hash: "0".repeat(40) }];
				if (is("zero")) return [{ ...entry, infohash_v2: "0".repeat(64) }];
				if (is("placeholder") && polls === 9) return [{ tags }];
				if (is("noState")) return [{ tags, hash: entry.hash }];
				if (is("noHash")) return [{ tags, state }];
				if (is("badHash")) return [{ tags, state, hash: "bad" }];
				if (is("mixed")) return [null as never, entry];
				if (is("conflict")) return [{ ...entry, state: "error" }, { hash: OTHER, state: ACTIVE }];
				return [entry];
			}
			return [{ tags: "churn-direct,churn-series-1", name: "South.Park.S28E01.1080p.WEB-DL", hash: "a".repeat(40) }];
		},
		addTorrent: async (input: { tags?: string[] }) => {
			adds++;
			ticket = input.tags?.find(t => t.startsWith("churn-request-"));
			tags = (input.tags ?? []).filter(t => !is("lostMarker") || t !== PENDING).join(",");
			if (is("invisible","unsafe","unsafeReject")) tags = tags.replace(PENDING, "churn-import");
			if (mode === "unauthorized" || mode === "http") throw new UpstreamError("qbittorrent", mode, "Rejected");
			if (is("duplicate")) throw new UpstreamError("qbittorrent", "http", "Rejected");
			if (is("invalid")) throw new UpstreamError("qbittorrent", "invalid_response", "Invalid response");
			if (is("invisible","failure","unsafeReject")) return { added: 0, pending: 0, failed: 1, torrentIds: [] };
			if (is("multiple")) return { added: 2, pending: 0, failed: 0, torrentIds: [] };
			if (is("mixedResult")) return { added: 1, pending: 0, failed: 1, torrentIds: [] };
			if (is("lost")) throw new Error("connection lost");
			return { added: 1 - pending, pending, failed: 0, torrentIds: pending ? [] : [is("zero") ? "0".repeat(64) : PRIMARY] };
		},
		addTags: async (ids: string[], values: string[]) => {
			mutations.push([...ids, ...values]);
			verifying = true;
			if (is("markerDuringAdd")) tags = tags.replace(PENDING, "");
			if (ids.includes(PRIMARY)) tags += "," + values.join(",");
		},
	};
	const run = () => grabTorrentDirect(config,
		{ size: 42, infoHash: is("lateAlias") ? "c".repeat(64) : is("magnet:badV2") ? "e".repeat(64) : is("magnet:mismatch") ? PRIMARY : is("badListing") ? "xyz" : is("zeroListing") ? "0".repeat(40) : is("magnet:zeros") ? undefined : is("lost","swapped") || mode.startsWith("brief") ? undefined : mode.startsWith("magnet:") || is("incomplete", "different") ? OTHER : PRIMARY, title: "South.Park.S28E01.1080p.WEB-DL", downloadUrl: is("provisional","earlySize") ? magnet + PRIMARY + "#title" : is("fragment") ? "magnet:?dn=Example#&xt=urn:btih:" + PRIMARY : is("magnet:zeros") ? magnet + PRIMARY : is("ftp") ? "ftp://test.invalid/release" : mode.startsWith("invalidTopic:") ? "magnet:?xt=" + mode.slice(13) : mode.startsWith("magnet:conflict") ? magnet + "a".repeat(40) + "&xt=urn:btih:" + PRIMARY : is("magnet:btmh", "magnet:badV1", "magnet:split", "magnet:split-reverse") ? hybrid + hybridId : mode.startsWith("magnet:") ? magnet + OTHER : "https://prowlarr.test/1/download?link=example" },
		{ kind: "series", arrId: 1, title: "South Park", coverage: { seasonNumbers: [28], episodeNumbers: [1] } },
		{ client, signal: controller.signal, actor: { id: "sam", name: "Sam", isAdmin: false },
			quota: { reserve: async (_, n) => { accounting.push(n); return true; }, release: (_, n) => { accounting.push(-n); } },
			deferCleanup: work => { deferred.push(work); }, monotonic: () => elapsed, pause: async ms => { elapsed += is("slow") ? 7000 : ms; } });
	const released = () => expect(accounting).toEqual([42,-42]);
	const quarantined = () => expect(importable()).toBe(false);
	const settle = () => deferred[0]!();
	const importable = () => awaitsDirectImport({tags,hash:PRIMARY,category:TV,progress:1,state:"uploading"});
	return { complete:()=>{completed=true;}, stateDir:config.stateDir, run, released, quarantined, settle, mutations, tags: () => tags, importable, beforeDeletion, accounting, removed, deferred, ticket: () => ticket, counts:(n:number)=>expect([polls,adds]).toEqual([n,1]),added:(n=0)=>expect(adds).toBe(n),get polls(){return polls} };
}

it.each([0, 1])("does not report a rejected remote link as grabbed (pending %i)", async pending => {
	const test = scenario(Infinity, pending);
	await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed", statusCode: 502 });
	test.counts(8);
});

it("refuses unverified reimports", async () => {
	const test = await confirmed(scenario(1));
	test.complete();
	await unconfirmed(test,"download_needs_attention");
	test.added(1);
});

it("sends once per ticket", async () => {
	const test = await confirmed(scenario(3));
	test.counts(4);
});

it("rejects concurrent hash matches", async () => {
	await unconfirmed(attempt("duplicate"),"qbittorrent_grab_failed");
});

it("isolates cleanup after queue errors", async () => {
	const test = await confirmed(scenario(2, 1, "transient"));
	expect(test.removed).toEqual([test.ticket()]);
});

it.each(["error", "missingFiles"])("does not confirm a ticket in %s", async state => {
	const test = await unconfirmed(attempt(state));
	test.released();
	await test.settle();
	test.quarantined();
});

it("recovers by ticket alone", async () => {
	const test = await confirmed(scenario(2, 1, "lost"));
	test.counts(3);
});

it("respects polling deadline", async () => {
	const test = await unconfirmed(scenario(2, 1, "slow"));
	test.counts(1);
});

it.each(["unauthorized", "http"])("preserves a definitive %s rejection", async mode => {
	const test = scenario(Infinity, 1, mode);
	await unconfirmed(test,"qbittorrent_grab_failed");
	expect(test.deferred).toHaveLength(0);
	expect(test.removed).toEqual([]);
});

it("cleans up after late arrival", async () => {
	const slow = scenario(8);
	const late = scenario(9);
	await Promise.all([
		confirmed(slow),
		unconfirmed(late),
	]);
	expect(slow.removed).toEqual([slow.ticket()]);
	expect(late.removed).toEqual([]);
	expect(late.ticket()).not.toBe(slow.ticket());
	expect(late.accounting).toEqual([42]);
	await late.settle();
	late.released();
	expect(late.polls).toBe(10);
	expect(late.removed).toEqual([late.ticket()]);
});

it.each(["error", "missingFiles"])("checks even a structured success in %s", async state => {
	await unconfirmed(scenario(1, 0, state));
});

it.each(["cleanup","malformed","invalid"])("accounts for %s reservations once",async mode=>{
	const test = await unconfirmed(mode==="invalid"?scenario(1,0,mode):scenario(Infinity,1,mode));
	expect(test.accounting).toEqual([42]);
	await expect(test.settle()).resolves.toBeUndefined();
	if(mode==="invalid") test.released(); else expect(test.accounting).toEqual([42]);
	if(mode!=="invalid") expect(test.removed).toEqual([]);
});

it("reserves a final slow read", async () => {
	await confirmed(scenario(8, 1, "latency"));
});

it("ignores unrelated malformed rows", async () => {
	await confirmed(attempt("mixed"));
});

it.each([0, 1])("never substitutes the advertised hash for a broken submission (pending %i)", async pending => {
	await unconfirmed(scenario(1, pending, "conflict"));
});

it.each(["noPath","importFailed","lateImported","imported","two","reverse","zeroQueue","noState", "noHash", "badHash"])("requires a healthy identified submission: %s", async mode => {
	await rejected(mode);
});

it("requires the ticket despite a hash match", async () => {
	const test = await confirmed(attempt("race"));
	expect(test.polls).toBe(3);
});

it("ignores zero v2 aliases", async () => {
	await unconfirmed(scenario(1, 0, "zero"));
});

it("retains an unresolved URL reservation past the last poll",async()=>{
	const test=await unconfirmed(scenario(Infinity));
	await test.settle();
	expect(test.accounting).toEqual([42]);
});

it("holds quota for unresolved tickets", async () => {
	const test = await unconfirmed(scenario(9, 1, "placeholder"));
	await test.settle();
	expect(test.polls).toBe(11);
	test.released();
});

it.each([[1, "meta", 3], [0, "meta", 3]] as const)("holds storage for %s/%s", async (pending, mode, polls) => {
	const test = await confirmed(scenario(1, pending, mode));
	expect(test.accounting).toEqual([42]);
	await test.settle();
	expect(test.polls).toBe(polls);
	test.released();
});

it("charges conflicting IDs once", async () => {
	const test = await unconfirmed(scenario(1, 0, "wrongID"));
	await test.settle();
	test.quarantined();
	test.released();
});

it("waits for owner and import tags", async () => {
	const test = await confirmed(scenario(1, 0, "lateTags"));
	expect(test.polls).toBe(3);
	await unconfirmed(scenario(1, 0, "untagged"));
});

it("releases on explicit rejection", async () => {
	const test = scenario(1, 0, "failure");
	await unconfirmed(test,"qbittorrent_grab_failed");
	expect(test.polls).toBe(0); // Never strip a failed request ticket.
	expect(test.deferred).toHaveLength(0);
	test.released();
});

it.each(["earlySize","forcedDL", "stalledDL", "queuedDL"])("avoids double charging %s", async state => {
	const test = await confirmed(attempt(state==="earlySize"?state:"active:"+state));
	test.released();
	expect(test.deferred).toHaveLength(0);
});

it.each(["churn-user-", PENDING, "churn-series-", "churn-covers-"])("requires %s even with the ticket", async tag => {
	await unconfirmed(attempt("omit:" + tag));
});

it("releases before cleanup", async () => {
	const test = scenario(1);
	await test.run();
	expect(test.beforeDeletion).toEqual([[42, -42]]);
});

it("ignores zero magnet hashes", async () => {
	await confirmed(scenario(1, 0, "magnet:zeros"));
});

it.each(["magnet:error","magnet:missingFiles","incomplete","magnet:noImport","magnet:unknown"])("blocks %s before mutating",async mode=>{
	const test=await unconfirmed(scenario(1,/error|missingFiles/.test(mode)?0:1,mode),"download_needs_attention");
	test.added();
});

it.each(["magnet:mismatch","magnet:btmh","fragment","magnet:conflict", "magnet:conflict-reverse"])("rejects conflicting topics %s", async mode => {
	const test = attempt(mode);
	await unconfirmed(test,"conflicting_transfer");
	test.added();
});

it("keeps quota when only dispatch is known", async () => {
	const test = await rejected("complete");
	expect(test.accounting).toEqual([42]);
});

it("pins the confirmed identity", async () => {
	const wrong = scenario(1, 0, "wrongID");
	await unconfirmed(wrong);
	wrong.quarantined();
	const right = scenario(1);
	await right.run();
	expect(right.importable()).toBe(true);
	const late = scenario(9);
	await unconfirmed(late);
	late.quarantined();
	await late.settle();
	for (const sample of [right, late]) {
		expect(sample.mutations).toEqual([[PRIMARY, expect.stringMatching(/^churn-import-v1-/)], [PRIMARY, PENDING, sample.ticket()], [PRIMARY, VERIFIED]]);
	}
	expect(wrong.mutations).toEqual([]);
	expect(late.importable()).toBe(true);
});

it("reports import activation failure", async () => {
	const test = await rejected("blocked");
	test.quarantined();
});

it("resumes after quota release", async () => {
	const test = await rejected("retryEnable");
	test.released();
	await test.settle();
	expect(test.importable()).toBe(true);
	test.released();
});

it("rejects pending magnet bypass", async () => {
	await unconfirmed(scenario(1, 0, "magnet:pending"),"download_needs_attention");
});

it("rechecks provider identity on restart", async () => {
	const media = SERIES, owner = "churn-user-0123456789abcdef", hash = "a".repeat(40);
	const removed: string[][] = [];
	const permissions: string[] = [];
	const client = {
		getTorrents: async () => [{ hash, save_path:ROOT, category: TV, state: ACTIVE,
			tags: ["churn-direct", ...permissions, ...(removed.length ? [] : [PENDING]), media, owner].join(",") }],
		addTags: async (_ids: string[], values: string[]) => { permissions.push(...values); },
		removeTags: async (ids: string[], tags: string[]) => { removed.push([...ids, ...tags]); },
	};
	const expected = { hash, media, owner, coverage: "-" };
	await expect(recoverPendingImport(client, { ...expected, hash: PRIMARY }, importState())).rejects.toThrow();
	expect(removed).toEqual([]);
	const dir=importState(), lock=claim(dir,"bind-"+hash)!;
	try {
		await expect(recoverPendingImport(client,expected,dir)).rejects.toThrow();
		expect([...removed,...permissions]).toEqual([]);
	} finally { lock.close(); }
	await recoverPendingImport(client, expected, dir);
	expect(removed).toEqual([[hash, PENDING]]);
});

it("protects staged URLs without markers", async () => {
	const test = await rejected("lostMarker");
	test.quarantined();
});
it("rejects ambiguous ticket metadata", async () => {
	await rejected("extra");
});
it("authorizes late metadata after charging", async () => {
	const test = await rejected("delayMedia");
	test.released();
	await test.settle();
	expect(test.importable()).toBe(true);
});

it.each(["silent","changedMedia","different", "badTwin"])("does not authorize ambiguous metadata %s", async mode => {
	const test = await rejected(mode);
	test.quarantined();
});

it.each(["multiple","mixedResult","magnet:pendingNew","lateAlias","vanished","truncated","brief", "briefReverse", "wrongCategory", "changedCategory"])("quarantines %s through reconciliation", async mode => {
	const test = await rejected(mode);
	await test.settle();
	test.quarantined();
});
it.each(["urn:btih:abc", "urn:btih:" + "0".repeat(40), "urn:btmh:1220abc", "unsupported",
	"urn:btih:" + "a".repeat(40) + "&xt=urn:btmh:invalid"])("rejects invalid topics %s", async topic => {
	const test = attempt("invalidTopic:" + topic);
	await unconfirmed(test,"conflicting_transfer");
	test.added();
});

it.each(["existingExtra", "existingWrong", "ftp"])("blocks incompatible direct downloads %s", async mode => {
	const test = attempt(mode);
	await expect(test.run()).rejects.toMatchObject({statusCode: 409});
	test.added();
});

it.each(["normal", "twin", "changed", "alias", "before", "during", "changedSecondary", "onlyV2"])("rechecks recovery before enabling %s", async mode => {
	const hash = "a".repeat(40), provider = "b".repeat(64), media = "churn-series-7";
	let tags = ["churn-direct", PENDING, media, "churn-request-1"];
	const client = {
		getTorrents: async () => {
			const adding = tags.some(t => t.startsWith("churn-import-v1-"));
			const one = {hash, save_path:ROOT, infohash_v1: mode === "onlyV2" ? undefined : mode === "changedSecondary" && adding ? "f".repeat(40) : mode === "during" && !adding ? hash : "e".repeat(40), state: ACTIVE, category: TV, tags: tags.join(","),
				infohash_v2: adding && mode === "changed" ? undefined : provider};
			if (mode === "alias") return [one, {...one, hash: OTHER, infohash_v2: undefined, tags: ""}];
			return adding && mode === "twin" ? [one, {...one, hash: OTHER, infohash_v2: undefined}] : [one];
		},
		addTags: async (ids: string[], values: string[]) => { expect(ids).toEqual([hash]); tags.push(...values); },
		removeTags: async (ids: string[], values: string[]) => {
			expect(ids).toEqual([hash]);
			tags = tags.filter(t => !values.includes(t));
		},
	};
	const result = recoverPendingImport(client, {hash: ["before", "during", "onlyV2"].includes(mode) ? hash : provider, owner: "-", media, coverage: "-"}, importState());
	if (mode === "normal") {
		await result;
		expect(tags).toEqual(["churn-direct", media, expect.stringMatching(/^churn-import-v1-/), VERIFIED]);
	} else {
		await expect(result).rejects.toThrow();
		expect(tags).toContain(PENDING);
	}
});

it.each(["badListing", "zeroListing", "markerDuringAdd"])("fails closed for %s", async mode => {
	const test = attempt(mode);
	await expect(test.run()).rejects.toBeDefined();
	if (test.deferred.length) await test.settle();
	test.quarantined();
});

it.each(["unsafe", "lateTwin"])("preserves the last import safeguard for %s", async mode => {
	const test = await rejected(mode);
	await test.settle();
	expect(test.removed).toEqual([]);
	test.quarantined();
});

it("drains verification at shutdown", async () => {
	const app = Fastify();
	const lifetime = directGrabLifetime(app);
	let finished = false;
	app.get("/test", async () => {
		lifetime.deferCleanup(async () => {
			await new Promise<void>(resolve => lifetime.signal.addEventListener("abort", () => resolve(), {once: true}));
			await Promise.resolve();
			finished = true;
		});
		return {};
	});
	await app.inject({url: "/test"});
	expect(finished).toBe(false);
	await app.close();
	expect(finished).toBe(true);
});

it.each(["unsafeReject", "swapped", "malformedMatch", "malformedMatch-reverse"])("never accepts a contradictory identity %s", async mode => {
	const test = attempt(mode);
	await expect(test.run()).rejects.toBeDefined();
	if (test.deferred.length) await test.settle();
	test.quarantined();
});

it("preserves hidden rejection safeguards", async () => {
	const test = scenario(Infinity, 1, "invisible");
	await unconfirmed(test,"qbittorrent_grab_failed");
	test.quarantined();
});

it.each(["magnet:truncated", "magnet:badV1", "magnet:badV2", "magnet:split", "magnet:split-reverse"])("rejects an explicit conflicting alias for %s", async mode => {
	await unconfirmed(attempt(mode),"conflicting_transfer");
});
it("preserves staging on shutdown", async () => {
	const test = await unconfirmed(scenario(9, 1, "shutdown"));
	await test.settle();
	test.quarantined();
	test.released();
});

it.each(["partialPending", "partialTicket"])("finishes a partial transition %s", async mode => {
	const test = attempt(mode);
	await test.run();
	expect(test.importable()).toBe(true);
});

it.each(["secondHolder","commitTwin"])("does not grant import when a second holder appears during %s", async mode => {
	const sample = await rejected(mode);
	for (const work of sample.deferred) await work();
	sample.quarantined();
});

it.each([true,false])("pins the original hybrid identity through recovery (restart %s)", async restart => {
	const sample = restart ? await rejected("blocked") : await confirmed(scenario(1));
	let tags = sample.tags().split(","), removedOnce = false;
	const v2 = "d".repeat(64), other = "e".repeat(64);
	const row = () => ({tags:tags.join(","),hash:PRIMARY,save_path:ROOT,infohash_v1:PRIMARY,
		infohash_v2:removedOnce&&!restart?other:v2,state:"uploading",progress:1,category:TV});
	const dir = importState();
	const recover = () => recoverPendingImport({
		getTorrents: async () => [row()],
		addTags: async (_, added) => { tags.push(...added); },
		removeTags: async (_, removed) => {
			const first = !removedOnce;
			removedOnce = true;
			if(first && restart) throw Error("restart");
			tags = tags.filter(t => !removed.includes(t));
		}
	}, {hash:restart?v2:PRIMARY,media:SERIES,owner:tags.find(t=>t.startsWith("churn-user-"))!,coverage:"churn-covers-s28-e1"}, dir);
	await expect(recover()).rejects.toThrow();
	if(!restart) return expect(tags).not.toContain(VERIFIED);
	await recover();
	expect(awaitsDirectImport(row())).toBe(true);
	expect(awaitsDirectImport({...row(),infohash_v2:other})).toBe(false);
});

it.each(["hybrid","hybridRetry"])("pins the second identity disclosed during staging: %s", async mode => {
	const sample = attempt(mode);
	await sample.run();
	const row = {tags:sample.tags(),hash:PRIMARY,infohash_v1:PRIMARY,infohash_v2:"d".repeat(64),state:"uploading",progress:1,category:TV};
	expect(awaitsDirectImport(row)).toBe(true);
	expect(awaitsDirectImport({...row, infohash_v2:"e".repeat(64)})).toBe(false);
});

it.each([PENDING,VERIFIED])("rejects an imported marker appearing during recovery at %s", async when => {
	const hash = "a".repeat(40), media = "churn-series-3";
	let tags = ["churn-direct",PENDING,media];
	await expect(recoverPendingImport({
		getTorrents: async () => [{hash,save_path:ROOT, tags:tags.join(","),state:"uploading",category:TV}],
		addTags: async (_, added) => { tags.push(...added); if (added.includes(when)) tags.push("churn-imported"); },
		removeTags: async (_, removed) => { tags = tags.filter(t => !removed.includes(t)); if (removed.includes(when)) tags.push("churn-imported"); },
	}, {hash, media,owner:"-",coverage:"-"}, importState())).rejects.toThrow();
});

it("reports missing durable approval", async () => {
	const sample = await confirmed(scenario(1));
	const row = {hash:PRIMARY,save_path:ROOT,state:"uploading",category:TV,progress:1,tags:sample.tags()};
	expect(finishedDirectDownloadMessage(withImportStatus([row],sample.stateDir)[0]!, "Sonarr")).toContain("importing");
	expect(finishedDirectDownloadMessage(withImportStatus([row],importState())[0]!, "Sonarr")).toContain("not verified");
	const moved = {...row,save_path:"/elsewhere",content_path:"/elsewhere/test.mkv"};
	expect(finishedDirectDownloadMessage(withImportStatus([moved],sample.stateDir)[0]!, "Sonarr")).toContain("not verified");
});

it("ignores provisional filenames", async () => {
	const sample = attempt("provisional");
	await sample.run();
	expect(sample.importable()).toBe(true);
});

it("ignores invalid intermediate paths", async () => {
	const sample = scenario(1);
	await sample.run();
	const row = {hash:PRIMARY,save_path:ROOT,state:"uploading",category:TV,progress:1,tags:sample.tags(),content_path:"/data/churn-tv/show.mkv"};
	expect(approved(sample.stateDir,{...row,tags:row.tags+",churn-series-4",content_path:"/data/churn-tv/other.mkv"},true)).toBe(false);
	expect(approved(sample.stateDir,row,true)).toBe(true);
});

import { importRecords, observeDownloads, mediaOwnerTag } from "../src/direct-grab.js";
import { downloadHolds } from "../src/download-holds.js";
import { mkdirSync, writeFileSync } from "node:fs";

for (const active of [true,false]) it.concurrent("recovers outstanding quota, active="+active, ctx=>{
	const dir=importState(ctx), ticket="churn-request-"+crypto.randomUUID();
	const row={hash:PRIMARY,tags:ticket+","+mediaOwnerTag("u")+",churn-imported",size:42};
	const a=downloadHolds(dir);
	a.reserve("u",ticket,42,a.revision("u"),()=>{});
	const b=downloadHolds(dir), revision=b.revision("u");
	for(const rows of [[],[{...row,size:0}],[{...row,tags:ticket}],[{...row,hash:""}]]){
		observeDownloads(dir,rows,()=>true);
		expect(b.revision("u")).toBe(revision);
	}
	observeDownloads(dir,[row],()=>active);
	if(!active){
		expect(b.revision("u")).toBe(revision);
		const {records,journal}=importRecords(dir);
		mkdirSync(records);
		writeFileSync(journal(row),JSON.stringify({ticket,completed:true}));
		observeDownloads(dir,[row],()=>false);
	}
	expect(b.revision("u")).toBeGreaterThan(revision);
});
