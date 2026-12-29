import { importState } from "./import-state.js";
import Fastify from "fastify";
import { migrateLegacyImports, directGrabLifetime, withImportStatus, finishedDirectDownloadMessage } from "../src/direct-grab.js";
import { UpstreamError } from "../src/errors.js";
import { awaitsDirectImport } from "../src/direct-import.js";
import { expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { approved, grabTorrentDirect, recoverPendingImport } from "../src/direct-grab.js";

function scenario(confirmAt: number, pending = 1, mode = "normal") {
  const deferred: (() => Promise<void>)[] = [];
  const beforeDeletion: number[][] = [];
  const accounting: number[] = [];
  const controller = new AbortController();
  let elapsed = 0;
  let polls = 0;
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
    hash:c.repeat(40),category:"churn-tv",save_path:"/data/churn-tv",state:"downloading",
    tags:"churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"
  })));
  const client = {
    getDefaultSavePath: async () => "/data",
    ensureCategory: async () => {},
    removeTags: async (_hashes: string[], remove: string[]) => {
      mutations.push([..._hashes, ...remove]);
      if (mode === "hybridRetry" && !lostRemoval && remove.some(tag=>tag.startsWith("churn-import-v1-"))) {
        lostRemoval=true; throw new Error("unavailable");
      }
      if (mode === "lateTwin" && polls === 1) throw new Error("retry");
      if (mode === "blocked" || (mode === "retryEnable" && polls <= 8)) throw new Error("cannot update tags");
      verifying = true;
      if (mode === "silent") return;
      if (!_hashes.includes("b".repeat(40))) return;
      if (mode === "partialPending" && polls === 1) remove = ["churn-unverified"];
      if (mode === "partialTicket" && polls === 1) remove = [ticket!];
      tags = tags.split(",").filter(tag => !remove.includes(tag)).join(",");
      if (mode === "changedMedia") tags = tags.replace("churn-series-1", "churn-series-9");
    },
    deleteRequestTag: async (tag: string) => { beforeDeletion.push([...accounting]); removed.push(tag); tags = tags.split(",").filter(t => t !== tag).join(","); if (mode === "cleanup") throw new Error("cleanup"); },
    getTorrents: async (timeout = 500) => {
      if (mode === "shutdown" && verifying) controller.abort();
      if (adds && !verifying) polls++;
      verifying = false;
      if (mode === "malformed" && polls >= 8) return {} as never;
      if (mode.startsWith("malformedMatch")) {
        const one = {hash: "b".repeat(40), state: "downloading", category: "churn-tv",
          tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"};
        const rows = [one, {...one, name: 42 as never}];
        return mode.endsWith("reverse") ? rows.reverse() : rows;
      }
      if (mode.startsWith("existing")) return [{hash: "b".repeat(40), state: "downloading",
        category: mode === "existingWrong" ? "tv" : "churn-tv",
        tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1" +
          (mode === "existingExtra" ? ",churn-series-2" : "")}];
      if (mode === "incomplete") return [{hash: "c".repeat(40), state: "downloading", tags: "churn-direct,churn-series-1"}];
      if (mode.startsWith("magnet:conflict")) {
        const rows = ["a", "b"].map(c => ({hash: c.repeat(40), state: "downloading"}));
        return mode.endsWith("reverse") ? rows.reverse() : rows;
      }
      if (mode === "magnet:truncated") return [{hash: "c".repeat(40), infohash_v2: "c".repeat(64), state: "downloading",
        category: "churn-tv", tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"}];
      if (mode === "magnet:noImport") return [{hash: "c".repeat(40), category: "churn-tv", state: "downloading", tags: "churn-direct,churn-series-1"}];
      if (mode === "magnet:badV1" || mode === "magnet:badV2") return [{hash: "c".repeat(40),
          infohash_v1: "d".repeat(40), infohash_v2: "a".repeat(64), category: "churn-tv", state: "downloading",
          tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"}];
      if (mode.startsWith("magnet:split")) {
        const rows = [{hash: "d".repeat(40), infohash_v2: "a".repeat(64), category: "churn-tv", state: "downloading",
          tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"},
          {hash: "c".repeat(40), state: "downloading"}];
        return mode.endsWith("reverse") ? rows.reverse() : rows;
      }
      if (mode === "magnet:btmh") return [{hash: "d".repeat(40), infohash_v2: "a".repeat(64), category: "churn-tv", state: "downloading", tags: "churn-direct,churn-import,churn-series-1,churn-user-0123456789abcdef,churn-covers-s28-e1"}];
      if (!adds && mode === "magnet:zeros") return [{hash: "d".repeat(40), infohash_v1: "0".repeat(40), state: "missingFiles"}];
      if (mode === "magnet:pending") return [{hash: "c".repeat(40), state: "downloading", tags: "churn-direct,churn-import,churn-unverified"}];
      if (mode === "magnet:pendingNew") return [];
      if (mode === "magnet:zeros" && adds) return [{hash: "b".repeat(40), category: "churn-tv", size: 42, state: "downloading", tags}];
      if (mode.startsWith("magnet:")) return [{hash: "c".repeat(40), state: mode.slice(7)}];
      if (adds && mode === "latency") {
        elapsed += Math.min(timeout, 100);
        if (timeout < 100) throw new Error("timeout");
      }
      if (adds && mode === "transient" && polls === 1) { throw new Error("temporary"); }
      if (adds && mode === "duplicate") return [{hash: "c".repeat(40), state: "downloading", tags: "churn-series-1"}];
      if (adds && mode === "race" && polls === 1) return [{hash: "c".repeat(40), state: "downloading"}];
      if (adds && polls >= confirmAt) {
        const state = ["error", "missingFiles"].includes(mode) ? mode : "downloading";
        const entry = { category: mode === "wrongCategory" || (mode === "changedCategory" && tags.includes("churn-import")) ? "sonarr" : "churn-tv", size: 42, tags: mode === "untagged" ? "" : tags, state, hash: "b".repeat(40), name: "Renamed by provider" };
        if (mode === "provisional") return [polls === 1 && !tags.includes("churn-import")
          ? {...entry, state:"metaDL", size:0, content_path:"/data/churn-tv/Temporary"}
          : {...entry, content_path:"/data/churn-tv/Show.mkv"}];
        if (mode === "delayMedia" && polls <= 9) return [{ ...entry, tags: tags.replace("churn-series-1", "") }];
        if (mode === "extra") return [{ ...entry, tags: tags + ",churn-series-2" }];
        if (mode.startsWith("omit:")) return [{ ...entry, tags: tags.split(",").filter(t => !t.startsWith(mode.slice(5))).join(",") }];
        if (mode.startsWith("active:")) return [{ ...entry, state: mode.slice(7) }];
        if ((mode === "meta" || (mode === "earlySize" && !tags.includes("churn-import"))) && polls === 1) return [{ ...entry, size: 0, state: "metaDL" }];
        if (mode === "lateTags" && polls === 1) return [{ ...entry, tags: "" }];
        if (mode === "badTwin" || (mode === "lateTwin" && polls === 2)) return [entry, {...entry, hash: "d".repeat(40), name: 2 as never}];
        if (mode.startsWith("hybrid") && tags.includes("churn-import-v1-")) return [{...entry, infohash_v1:"b".repeat(40), infohash_v2:"d".repeat(64)}];
        if (mode === "commitTwin" && tags.includes("churn-verified-v1")) return [entry, {...entry, hash: "d".repeat(40), tags: ticket!}];
        if (mode === "secondHolder" && !tags.includes(ticket!)) return [entry, {...entry, hash: "d".repeat(40), tags: ticket!}];
        if (mode === "truncated") return [{...entry, infohash_v2:"b".repeat(64)}];
        if (mode === "vanished" && polls === 1) return [{...entry, infohash_v1:"d".repeat(40), tags:tags.replace("churn-series-1","")}];
        if (mode === "lateAlias") return polls === 1 ? [entry, {...entry, tags: ""}] : [{...entry, infohash_v2:"c".repeat(64)}];
        if (mode === "swapped" && polls === 1) return [{...entry, hash: "d".repeat(40), state: 5 as never}];
        if (mode === "wrongID") return [{ ...entry, tags, hash: "d".repeat(40) }];
        if (mode === "two" || mode === "reverse" || (polls === 1 && mode.startsWith("brief"))) {
          const rows = [entry, { ...entry, hash: "d".repeat(40) }];
          return mode === "two" || mode === "brief" ? rows : rows.reverse();
        }
        if (mode === "complete") return [{ ...entry, tags: tags + ",churn-imported", state: "uploading", progress: 1 }];
        if (mode === "lateImported" && !tags.includes("churn-unverified")) return [{...entry,tags:tags+",churn-imported"}];
        if (mode === "imported") return [{ ...entry, tags: tags + ",churn-imported" }];
        if (mode === "importFailed") return [{ ...entry, tags: tags + ",churn-import-failed" }];
        if (mode === "zeroQueue") return [{ ...entry, hash: "0".repeat(40) }];
        if (mode === "zero") return [{ ...entry, infohash_v2: "0".repeat(64) }];
        if (mode === "placeholder" && polls === 9) return [{ tags }];
        if (mode === "noState") return [{ tags, hash: entry.hash }];
        if (mode === "noHash") return [{ tags, state }];
        if (mode === "badHash") return [{ tags, state, hash: "bad" }];
        if (mode === "mixed") return [null as never, entry];
        if (mode === "conflict") return [{ ...entry, state: "error" }, { hash: "c".repeat(40), state: "downloading" }];
        return [entry];
      }
      return [{ tags: "churn-direct,churn-series-1", name: "South.Park.S28E01.1080p.WEB-DL", hash: "a".repeat(40) }];
    },
    addTorrent: async (input: { tags?: string[] }) => {
      adds++;
      ticket = input.tags?.find(t => t.startsWith("churn-request-"));
      tags = (input.tags ?? []).filter(t => mode !== "lostMarker" || t !== "churn-unverified").join(",");
      if (mode === "invisible" || mode === "unsafe" || mode === "unsafeReject") tags = tags.replace("churn-unverified", "churn-import");
      if (mode === "unauthorized" || mode === "http") throw new UpstreamError("qbittorrent", mode, "Rejected");
      if (mode === "duplicate") throw new UpstreamError("qbittorrent", "http", "Rejected");
      if (mode === "invalid") throw new UpstreamError("qbittorrent", "invalid_response", "Invalid response");
      if (mode === "invisible" || mode === "failure" || mode === "unsafeReject") return { added: 0, pending: 0, failed: 1, torrentIds: [] };
      if (mode === "multiple") return { added: 2, pending: 0, failed: 0, torrentIds: [] };
      if (mode === "mixedResult") return { added: 1, pending: 0, failed: 1, torrentIds: [] };
      if (mode === "lost") throw new Error("connection lost");
      return { added: 1 - pending, pending, failed: 0, torrentIds: pending ? [] : [mode === "zero" ? "0".repeat(64) : "b".repeat(40)] };
    },
    addTags: async (ids: string[], values: string[]) => {
      mutations.push([...ids, ...values]);
      verifying = true;
      if (mode === "markerDuringAdd") tags = tags.replace("churn-unverified", "");
      if (ids.includes("b".repeat(40))) tags += "," + values.join(",");
    },
  };
  const run = () => grabTorrentDirect(config,
    { size: 42, infoHash: mode === "lateAlias" ? "c".repeat(64) : mode === "magnet:badV2" ? "e".repeat(64) : mode === "magnet:mismatch" ? "b".repeat(40) : mode === "badListing" ? "xyz" : mode === "zeroListing" ? "0".repeat(40) : mode === "magnet:zeros" ? undefined : mode === "lost" || mode === "swapped" || mode.startsWith("brief") ? undefined : mode.startsWith("magnet:") || ["incomplete", "different"].includes(mode) ? "c".repeat(40) : "b".repeat(40), title: "South.Park.S28E01.1080p.WEB-DL", downloadUrl: mode === "provisional" || mode === "earlySize" ? "magnet:?xt=urn:btih:" + "b".repeat(40) + "#title" : mode === "fragment" ? "magnet:?dn=Example#&xt=urn:btih:" + "b".repeat(40) : mode === "magnet:zeros" ? "magnet:?xt=urn:btih:" + "b".repeat(40) : mode === "ftp" ? "ftp://test.invalid/release" : mode.startsWith("invalidTopic:") ? "magnet:?xt=" + mode.slice(13) : mode.startsWith("magnet:conflict") ? "magnet:?xt=urn:btih:" + "a".repeat(40) + "&xt=urn:btih:" + "b".repeat(40) : ["magnet:btmh", "magnet:badV1", "magnet:split", "magnet:split-reverse"].includes(mode) ? "magnet:?xt=urn:btmh:1220" + "a".repeat(64) : mode.startsWith("magnet:") ? "magnet:?xt=urn:btih:" + "c".repeat(40) : "https://prowlarr.test/1/download?link=example" },
    { kind: "series", arrId: 1, title: "South Park", coverage: { seasonNumbers: [28], episodeNumbers: [1] } },
    { client, signal: controller.signal, actor: { id: "sam", name: "Sam", isAdmin: false },
      quota: { reserve: async (_, n) => { accounting.push(n); }, release: (_, n) => { accounting.push(-n); } },
      deferCleanup: work => { deferred.push(work); }, monotonic: () => elapsed, pause: async ms => { elapsed += mode === "slow" ? 7000 : ms; } });
  return { stateDir:config.stateDir, run, mutations, tags: () => tags, importable: () => awaitsDirectImport({tags, hash:"b".repeat(40), category:"churn-tv", progress: 1, state: "uploading"}), beforeDeletion, accounting, removed, deferred, ticket: () => ticket, counts: () => ({ polls, adds }) };
}

it.each([0, 1])("does not report a rejected remote link as grabbed (pending %i)", async pending => {
  const test = scenario(Infinity, pending);
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed", statusCode: 502 });
  expect(test.counts()).toEqual({ polls: 8, adds: 1 });
});

it("waits for this exact request and never sends a second one", async () => {
  const test = scenario(3);
  await expect(test.run()).resolves.toMatchObject({ alreadyDownloading: false });
  expect(test.counts()).toEqual({ polls: 4, adds: 1 });
});

it("does not turn rejection into success when a concurrent hash appears", async () => {
  await expect(scenario(1, 1, "duplicate").run()).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
});

it("allows a queue read to fail and removes only its own temporary tag", async () => {
  const test = scenario(2, 1, "transient");
  await expect(test.run()).resolves.toMatchObject({ alreadyDownloading: false });
  expect(test.removed).toEqual([test.ticket()]);
});

it.each(["error", "missingFiles"])("does not confirm a ticket in %s", async state => {
  const test = scenario(1, 1, state);
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.accounting).toEqual([42, -42]);
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it("confirms a lost add response by ticket without a hash", async () => {
  const test = scenario(2, 1, "lost");
  await expect(test.run()).resolves.toMatchObject({ alreadyDownloading: false });
  expect(test.counts()).toEqual({ polls: 3, adds: 1 });
});

it("stops polling when the deadline passes during a wait", async () => {
  const test = scenario(2, 1, "slow");
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed" });
  expect(test.counts()).toEqual({ polls: 1, adds: 1 });
});

it.each(["unauthorized", "http"])("preserves a definitive %s rejection", async mode => {
  const test = scenario(Infinity, 1, mode);
  await expect(test.run()).rejects.toMatchObject({ code: "qbittorrent_grab_failed" });
  expect(test.deferred).toHaveLength(0);
  expect(test.removed).toEqual([]);
});

it("covers the full confirmation window and cleans up a late transfer independently", async () => {
  const slow = scenario(8);
  const late = scenario(9);
  await Promise.all([
    expect(slow.run()).resolves.toMatchObject({ alreadyDownloading: false }),
    expect(late.run()).rejects.toMatchObject({ code: "download_unconfirmed" }),
  ]);
  expect(slow.removed).toEqual([slow.ticket()]);
  expect(late.removed).toEqual([]);
  expect(late.ticket()).not.toBe(slow.ticket());
  expect(late.accounting).toEqual([42]);
  await late.deferred[0]!();
  expect(late.accounting).toEqual([42, -42]);
  expect(late.counts().polls).toBe(10);
  expect(late.removed).toEqual([late.ticket()]);
});

it.each(["error", "missingFiles"])("checks even a structured success in %s", async state => {
  await expect(scenario(1, 0, state).run()).rejects.toMatchObject({ code: "download_unconfirmed" });
});

it("releases a timed out reservation without deleting its unresolved ticket", async () => {
  const test = scenario(Infinity, 1, "cleanup");
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed" });
  expect(test.accounting).toEqual([42]);
  await test.deferred[0]!();
  expect(test.accounting).toEqual([42, -42]);
  expect(test.removed).toEqual([]);
});

it("leaves time for a final queue read when reads take 100 ms", async () => {
  await expect(scenario(8, 1, "latency").run()).resolves.toMatchObject({ alreadyDownloading: false });
});

it.each(["error", "missingFiles"])("refuses an existing %s magnet without resubmitting", async state => {
  const test = scenario(1, 0, "magnet:" + state);
  await expect(test.run()).rejects.toMatchObject({ code: "download_needs_attention" });
  expect(test.counts().adds).toBe(0);
});

it("survives malformed queue data while reconciling a late add", async () => {
  const test = scenario(Infinity, 1, "malformed");
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed" });
  await expect(test.deferred[0]!()).resolves.toBeUndefined();
  expect(test.removed).toEqual([]);
  expect(test.accounting).toEqual([42, -42]);
});

it("ignores malformed unrelated records while confirming a tagged torrent", async () => {
  await expect(scenario(1, 1, "mixed").run()).resolves.toMatchObject({ alreadyDownloading: false });
});

it.each([0, 1])("never substitutes the advertised hash for a broken submission (pending %i)", async pending => {
  await expect(scenario(1, pending, "conflict").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it.each(["noState", "noHash", "badHash"])("requires a healthy identified submission: %s", async mode => {
  await expect(scenario(1, 1, mode).run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it("waits for the ticket despite a concurrent advertised hash", async () => {
  const test = scenario(1, 1, "race");
  await expect(test.run()).resolves.toMatchObject({alreadyDownloading: false});
  expect(test.counts().polls).toBe(3);
});

it("does not match an unrelated torrent through a zero v2 placeholder", async () => {
  await expect(scenario(1, 0, "zero").run()).rejects.toMatchObject({ code: "download_unconfirmed" });
});

it("retains quota until a late ticket has an identity, owner and size", async () => {
  const test = scenario(9, 1, "placeholder");
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed" });
  await test.deferred[0]!();
  expect(test.counts().polls).toBe(11);
  expect(test.accounting).toEqual([42, -42]);
});

it.each([[1, "meta", 3], [0, "meta", 3]] as const)("holds storage for %s/%s", async (pending, mode, polls) => {
  const test = scenario(1, pending, mode);
  await expect(test.run()).resolves.toMatchObject({alreadyDownloading: false});
  expect(test.accounting).toEqual([42]);
  await test.deferred[0]!();
  expect(test.counts().polls).toBe(polls);
  expect(test.accounting).toEqual([42, -42]);
});

it("refuses conflicting IDs without double charging the user", async () => {
  const test = scenario(1, 0, "wrongID");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
  expect(test.accounting).toEqual([42, -42]);
});

it("waits for the persistent ownership and import tags even on structured success", async () => {
  const test = scenario(1, 0, "lateTags");
  await expect(test.run()).resolves.toMatchObject({alreadyDownloading: false});
  expect(test.counts().polls).toBe(3);
  await expect(scenario(1, 0, "untagged").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it("releases a definitive structured rejection immediately", async () => {
  const test = scenario(1, 0, "failure");
  await expect(test.run()).rejects.toMatchObject({code: "qbittorrent_grab_failed"});
  expect(test.counts().polls).toBe(0); // Never strip a failed request ticket.
  expect(test.deferred).toHaveLength(0);
  expect(test.accounting).toEqual([42, -42]);
});

it.each(["forcedDL", "stalledDL", "queuedDL"])("avoids double charging %s", async state => {
  const test = scenario(1, 1, "active:" + state);
  await expect(test.run()).resolves.toMatchObject({alreadyDownloading: false});
  expect(test.accounting).toEqual([42, -42]);
  expect(test.deferred).toHaveLength(0);
});

it.each(["churn-user-", "churn-unverified", "churn-series-", "churn-covers-"])("requires %s even with the ticket", async tag => {
  await expect(scenario(1, 1, "omit:" + tag).run()).rejects.toMatchObject({ code: "download_unconfirmed" });
});

it("rejects a tagged placeholder without a usable queue hash", async () => {
  await expect(scenario(1, 1, "zeroQueue").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it("releases the reservation before cleanup starts", async () => {
  const test = scenario(1);
  await test.run();
  expect(test.beforeDeletion).toEqual([[42, -42]]);
});

it("ignores zero placeholder hashes when checking for a magnet", async () => {
  await expect(scenario(1, 0, "magnet:zeros").run()).resolves.toMatchObject({ alreadyDownloading: false });
});

it("does not confirm a malformed response even with a later tagged torrent", async () => {
  const test = scenario(1, 0, "invalid");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.accounting).toEqual([42]);
  await test.deferred[0]!();
  expect(test.accounting).toEqual([42, -42]);
});

it("refuses to report a retry as successful when import tags never arrived", async () => {
  const test = scenario(1, 1, "incomplete");
  await expect(test.run()).rejects.toMatchObject({code: "download_needs_attention"});
  expect(test.counts().adds).toBe(0);
});

it("rejects an unconfirmed v1 listing even with the v2 topic", async () => {
  const test = scenario(1, 1, "magnet:btmh");
  await expect(test.run()).rejects.toMatchObject({code:"conflicting_transfer"});
  expect(test.counts().adds).toBe(0);
});

it.each(["magnet:conflict", "magnet:conflict-reverse"])("rejects conflicting topics %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({ code: "conflicting_transfer" });
  expect(test.counts().adds).toBe(0);
});

it("does not confirm an import failure", async () => {
  await expect(scenario(1, 1, "importFailed").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it("rejects an imported marker while still staged", async () => {
  await expect(scenario(1, 1, "lateImported").run()).rejects.toMatchObject({code:"download_unconfirmed"});
  await expect(scenario(1, 1, "imported").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it.each(["two", "reverse"])("does not guess between tagged transfers in %s order", async mode => {
  await expect(scenario(1, 1, mode).run()).rejects.toMatchObject({code: "download_unconfirmed"});
});

it("releases the reservation for an imported and completed download", async () => {
  const test = scenario(1, 1, "complete");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.accounting).toEqual([42, -42]);
});

it("enables import only for the confirmed identity", async () => {
  const wrong = scenario(1, 0, "wrongID");
  await expect(wrong.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(wrong.importable()).toBe(false);
  const right = scenario(1);
  await right.run();
  expect(right.importable()).toBe(true);
  const late = scenario(9);
  await expect(late.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(late.importable()).toBe(false);
  await late.deferred[0]!();
  for (const sample of [right, late]) {
    expect(sample.mutations).toEqual([["b".repeat(40), expect.stringMatching(/^churn-import-v1-/)], ["b".repeat(40), "churn-unverified", sample.ticket()], ["b".repeat(40), "churn-verified-v1"]]);
  }
  expect(wrong.mutations).toEqual([]);
  expect(late.importable()).toBe(true);
});

it("does not report success if enabling import fails", async () => {
  const test = scenario(1, 1, "blocked");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.importable()).toBe(false);
});

it("resumes import authorization independently of the released quota", async () => {
  const test = scenario(1, 1, "retryEnable");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.accounting).toEqual([42, -42]);
  await test.deferred[0]!();
  expect(test.importable()).toBe(true);
  expect(test.accounting).toEqual([42, -42]);
});

it("does not use a magnet to bypass a pending import", async () => {
  await expect(scenario(1, 0, "magnet:pending").run()).rejects.toMatchObject({code: "download_needs_attention"});
});

it("revalidates a staged transfer after restart and refuses a conflicting provider identity", async () => {
  const media = "churn-series-1", owner = "churn-user-0123456789abcdef", hash = "a".repeat(40);
  const removed: string[][] = [];
  const permissions: string[] = [];
  const client = {
    getTorrents: async () => [{ hash, save_path:"/data/churn-tv", category: "churn-tv", state: "downloading",
      tags: ["churn-direct", ...permissions, ...(removed.length ? [] : ["churn-unverified"]), media, owner].join(",") }],
    addTags: async (_ids: string[], values: string[]) => { permissions.push(...values); },
    removeTags: async (ids: string[], tags: string[]) => { removed.push([...ids, ...tags]); },
  };
  const expected = { hash, media, owner, coverage: "-" };
  await expect(recoverPendingImport(client, { ...expected, hash: "b".repeat(40) }, importState())).rejects.toThrow();
  expect(removed).toEqual([]);
  await recoverPendingImport(client, expected, importState());
  expect(removed).toEqual([[hash, "churn-unverified"]]);
});

it("cannot import a staged URL when its pending marker is dropped", async () => {
  const test = scenario(1, 1, "lostMarker");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.importable()).toBe(false);
});
it("refuses ambiguous ticketed metadata", async () => {
  await expect(scenario(1, 1, "extra").run()).rejects.toMatchObject({code: "download_unconfirmed"});
});
it("authorizes late metadata even after charging storage", async () => {
  const test = scenario(1, 1, "delayMedia");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.accounting).toEqual([42, -42]);
  await test.deferred[0]!();
  expect(test.importable()).toBe(true);
});
it("does not trust a successful response without the tag change", async () => {
  const test = scenario(1, 1, "silent");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.importable()).toBe(false);
});

it.each(["different", "badTwin"])("does not authorize ambiguous metadata %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  expect(test.importable()).toBe(false);
});

it.each(["brief", "briefReverse", "wrongCategory", "changedCategory"])("quarantines %s through reconciliation", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});
it.each(["urn:btih:abc", "urn:btih:" + "0".repeat(40), "urn:btmh:1220abc", "unsupported",
  "urn:btih:" + "a".repeat(40) + "&xt=urn:btmh:invalid"])("rejects invalid topics %s", async topic => {
  const test = scenario(1, 1, "invalidTopic:" + topic);
  await expect(test.run()).rejects.toMatchObject({code: "conflicting_transfer"});
  expect(test.counts().adds).toBe(0);
});

it.each(["existingExtra", "existingWrong", "ftp"])("blocks incompatible direct downloads %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({statusCode: 409});
  expect(test.counts().adds).toBe(0);
});

it.each(["normal", "twin", "changed", "alias", "before", "during", "changedSecondary", "onlyV2"])("rechecks recovery before enabling %s", async mode => {
  const hash = "a".repeat(40), provider = "b".repeat(64), media = "churn-series-7";
  let tags = ["churn-direct", "churn-unverified", media, "churn-request-1"];
  const client = {
    getTorrents: async () => {
      const adding = tags.some(t => t.startsWith("churn-import-v1-"));
      const one = {hash, save_path:"/data/churn-tv", infohash_v1: mode === "onlyV2" ? undefined : mode === "changedSecondary" && adding ? "f".repeat(40) : mode === "during" && !adding ? hash : "e".repeat(40), state: "downloading", category: "churn-tv", tags: tags.join(","),
        infohash_v2: adding && mode === "changed" ? undefined : provider};
      if (mode === "alias") return [one, {...one, hash: "c".repeat(40), infohash_v2: undefined, tags: ""}];
      return adding && mode === "twin" ? [one, {...one, hash: "c".repeat(40), infohash_v2: undefined}] : [one];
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
    expect(tags).toEqual(["churn-direct", media, expect.stringMatching(/^churn-import-v1-/), "churn-verified-v1"]);
  } else {
    await expect(result).rejects.toThrow();
    expect(tags).toContain("churn-unverified");
  }
});

it.each(["badListing", "zeroListing", "markerDuringAdd"])("fails closed for %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toBeDefined();
  if (test.deferred.length) await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it.each(["unsafe", "lateTwin"])("preserves the last import safeguard for %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.removed).toEqual([]);
  expect(test.importable()).toBe(false);
});

it("cancels pending verification and drains work when the server closes", async () => {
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
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toBeDefined();
  if (test.deferred.length) await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it.each(["magnet:mismatch", "magnet:noImport", "magnet:unknown"])("blocks %s before mutating", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code: mode === "magnet:mismatch" ? "conflicting_transfer" : "download_needs_attention"});
  expect(test.counts().adds).toBe(0);
});

it.each(["multiple", "mixedResult", "magnet:pendingNew"])("requires a single verified result for %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code:"download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it("does not remove a hidden rejected transfer's last import safeguard", async () => {
  const test = scenario(Infinity, 1, "invisible");
  await expect(test.run()).rejects.toMatchObject({code:"qbittorrent_grab_failed"});
  expect(test.importable()).toBe(false);
});
it("does not treat an exact topic in a fragment as an identity", async () => {
  const test = scenario(1, 1, "fragment");
  await expect(test.run()).rejects.toMatchObject({code:"conflicting_transfer"});
  expect(test.counts().adds).toBe(0);
});

it("accounts for newly known size on authorization readback and ignores display fragments", async () => {
  const test = scenario(1, 1, "earlySize");
  await test.run();
  expect(test.accounting).toEqual([42, -42]);
  expect(test.deferred).toHaveLength(0);
});

it.each(["magnet:truncated", "magnet:badV1", "magnet:badV2", "magnet:split", "magnet:split-reverse"])("rejects an explicit conflicting alias for %s", async mode => {
  await expect(scenario(1, 1, mode).run()).rejects.toMatchObject({code: "conflicting_transfer"});
});
it("keeps authorization staged when shutdown interrupts the verification read", async () => {
  const test = scenario(9, 1, "shutdown");
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
  expect(test.accounting).toEqual([42, -42]);
});

it("remembers ambiguous handles before the advertised alias arrives", async () => {
  const test = scenario(1, 1, "lateAlias");
  await expect(test.run()).rejects.toMatchObject({code:"download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it.each(["vanished", "truncated"])("requires consistent explicit v1 evidence for %s", async mode => {
  const test = scenario(1, 1, mode);
  await expect(test.run()).rejects.toMatchObject({code: "download_unconfirmed"});
  await test.deferred[0]!();
  expect(test.importable()).toBe(false);
});

it("keeps changed metadata out of the importer even after both guards are removed", async () => {
  const test = scenario(1, 1, "changedMedia");
  await expect(test.run()).rejects.toMatchObject({code:"download_unconfirmed"});
  expect(test.importable()).toBe(false);
});
it.each(["partialPending", "partialTicket"])("finishes a partial transition %s", async mode => {
  const test = scenario(1, 1, mode);
  await test.run();
  expect(test.importable()).toBe(true);
});

it.each(["secondHolder","commitTwin"])("does not grant import when a second holder appears during %s", async mode => {
  const sample = scenario(1, 1, mode);
  await expect(sample.run()).rejects.toMatchObject({code:"download_unconfirmed"});
  for (const work of sample.deferred) await work();
  expect(sample.importable()).toBe(false);
});

it("rebinds a recovered hybrid to both verified identities", async () => {
  const sample = scenario(1, 1, "blocked");
  await expect(sample.run()).rejects.toMatchObject({code:"download_unconfirmed"});
  let tags = sample.tags().split(",");
  const v1 = "b".repeat(40), v2 = "d".repeat(64);
  const row = () => ({tags: tags.join(","), hash:v1, save_path:"/data/churn-tv", infohash_v1:v1, infohash_v2:v2, state:"uploading", progress:1, category:"churn-tv"});
  const stateDir = importState();
  let interrupted = false;
  const recover = () => recoverPendingImport({
    getTorrents: async () => [row()],
    addTags: async (_, added) => { tags.push(...added); },
    removeTags: async (_, removed) => { if (!interrupted) { interrupted = true; throw new Error("restart"); } tags = tags.filter(t => !removed.includes(t)); },
  }, {hash:v2, media:"churn-series-1",owner:tags.find(t => t.startsWith("churn-user-"))!, coverage:"churn-covers-s28-e1"}, stateDir);
  await expect(recover()).rejects.toThrow();
  await recover();
  expect(awaitsDirectImport(row())).toBe(true);
  expect(awaitsDirectImport({...row(), infohash_v2:"e".repeat(64)})).toBe(false);
});

it.each(["hybrid","hybridRetry"])("pins the second identity disclosed during staging: %s", async mode => {
  const sample = scenario(1, 1, mode);
  await sample.run();
  const row = {tags:sample.tags(),hash:"b".repeat(40),infohash_v1:"b".repeat(40),infohash_v2:"d".repeat(64),state:"uploading",progress:1,category:"churn-tv"};
  expect(awaitsDirectImport(row)).toBe(true);
  expect(awaitsDirectImport({...row, infohash_v2:"e".repeat(64)})).toBe(false);
});

it("preserves the original secondary identity through rollback", async () => {
  const sample = scenario(1);
  await sample.run();
  let tags = sample.tags().split(",");
  let rolledBack = false;
  const v1 = "b".repeat(40);
  const row = () => ({tags: tags.join(","), hash:v1, save_path:"/data/churn-tv", infohash_v1:v1,
    infohash_v2: (rolledBack ? "e" : "d").repeat(64),
    state:"uploading", progress:1, category:"churn-tv"});
  await expect(recoverPendingImport({
    getTorrents: async () => [row()],
    addTags: async (_, added) => { tags.push(...added); },
    removeTags: async (_, removed) => { rolledBack = true; tags = tags.filter(t => !removed.includes(t)); },
  }, {hash:v1, media:"churn-series-1",owner:tags.find(t => t.startsWith("churn-user-"))!, coverage:"churn-covers-s28-e1"}, importState())).rejects.toThrow();
  expect(tags).not.toContain("churn-verified-v1");
});

it.each(["churn-unverified","churn-verified-v1"])("rejects an imported marker appearing during recovery at %s", async when => {
  const hash = "a".repeat(40), media = "churn-series-3";
  let tags = ["churn-direct","churn-unverified",media];
  await expect(recoverPendingImport({
    getTorrents: async () => [{hash,save_path:"/data/churn-tv", tags:tags.join(","),state:"uploading",category:"churn-tv"}],
    addTags: async (_, added) => { tags.push(...added); if (added.includes(when)) tags.push("churn-imported"); },
    removeTags: async (_, removed) => { tags = tags.filter(t => !removed.includes(t)); if (removed.includes(when)) tags.push("churn-imported"); },
  }, {hash, media,owner:"-",coverage:"-"}, importState())).rejects.toThrow();
});

it("reports missing durable approval after a restart", async () => {
  const sample = scenario(1);
  await sample.run();
  const row = {hash:"b".repeat(40),state:"uploading",category:"churn-tv",progress:1,tags:sample.tags()};
  expect(finishedDirectDownloadMessage(withImportStatus([row],sample.stateDir)[0]!, "Sonarr")).toContain("importing");
  expect(finishedDirectDownloadMessage(withImportStatus([row],importState())[0]!, "Sonarr")).toContain("not verified");
});

it("refuses a moved torrent before the first import scan", async () => {
  const sample = scenario(1);
  await sample.run();
  const moved = {hash:"b".repeat(40),state:"uploading",category:"churn-tv",progress:1,tags:sample.tags(),save_path:"/elsewhere",content_path:"/elsewhere/test.mkv"};
  expect(finishedDirectDownloadMessage(withImportStatus([moved],sample.stateDir)[0]!, "Sonarr")).toContain("not verified");
});

it("does not pin a provisional magnet filename", async () => {
  const sample = scenario(1,1,"provisional");
  await sample.run();
  expect(sample.importable()).toBe(true);
});

it("does not let an invalid intermediate row pin the receipt", async () => {
  const sample = scenario(1);
  await sample.run();
  const row = {hash:"b".repeat(40),state:"uploading",category:"churn-tv",progress:1,tags:sample.tags(),content_path:"/data/churn-tv/show.mkv"};
  expect(approved(sample.stateDir,{...row,tags:row.tags+",churn-series-4",content_path:"/data/churn-tv/other.mkv"},true)).toBe(false);
  expect(approved(sample.stateDir,row,true)).toBe(true);
});
