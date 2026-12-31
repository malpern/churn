import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

import { checkLocation, claim, importRecords, publish, receipt, validRoot, verifiedLocation } from "../src/import-records.js";
import { importState } from "./import-state.js";

const V1 = "a".repeat(40);
const V2 = "b".repeat(64);
const ROOT = "/data/churn-tv";
const row = { hash: V1, save_path: ROOT, content_path: ROOT + "/Show.mkv" };

it.concurrent("lets one holder claim a name at a time", context => {
  const dir = importState(context);
  const first = claim(dir)!;
  expect(claim(dir)).toBeUndefined();
  const other = claim(dir, "bind")!;
  first.close();
  const next = claim(dir)!;
  expect(next).toBeDefined();
  for (const db of [other, next]) db.close();
});

it.concurrent("finds one journal through any hash, and refuses two", context => {
  const records = importRecords(importState(context));
  const both = { hash: V1, infohash_v2: V2 };
  mkdirSync(records.records);
  writeFileSync(records.journal({ hash: V1 }), "{}");
  // The alias link is what connects the second hash.
  expect(records.journal({ hash: V2 })).not.toBe(records.journal({ hash: V1 }));
  writeFileSync(records.aliasFile(V2), records.recordId({ hash: V1 }));
  expect(records.journal({ hash: V2 })).toBe(records.journal({ hash: V1 }));
  expect(records.journal(both)).toBe(records.journal({ hash: V1 }));
  writeFileSync(path.join(records.records, records.digest(V2)), "{}");
  expect(() => records.journal(both)).toThrow("conflicting import identities");
  writeFileSync(records.aliasFile(V1), "../escape");
  expect(() => records.recordId({ hash: V1 })).toThrow("invalid import index");
});

it.concurrent("accepts only content inside the save folder", () => {
  expect(verifiedLocation(row, ROOT + "/")).toEqual({ root: ROOT, content: ROOT + "/Show.mkv" });
  expect(verifiedLocation({ ...row, content_path: undefined }, ROOT)).toEqual({ root: ROOT });
  // A name shown before the metadata arrives can still change.
  for (const early of [{ state: "metaDL" }, { state: "forcedMetaDL" }, { has_metadata: false }]) {
    expect(verifiedLocation({ ...row, ...early }, ROOT)).toEqual({ root: ROOT });
  }
  for (const wrong of [{ save_path: undefined }, { save_path: "/elsewhere" }, { save_path: ROOT + "/../churn-tv" },
    { content_path: "/data/churn-tv-other/Show.mkv" }, { content_path: ROOT + "/../x" }, { content_path: "Show.mkv" }]) {
    expect(verifiedLocation({ ...row, ...wrong }, ROOT)).toBeUndefined();
  }
  // Unfinished files can be elsewhere, or have another name, until they are complete.
  for (const content_path of ["/data/incomplete/Show.mkv", ROOT + "/Show.mkv.!qB"]) {
    expect(verifiedLocation({ ...row, content_path, progress: 0.5 }, ROOT)).toEqual({ root: ROOT });
  }
  expect(verifiedLocation({ ...row, content_path: "/data/incomplete/Show.mkv", progress: 1 }, ROOT)).toBeUndefined();
  expect(verifiedLocation({ ...row, content_path: "/data/../x", progress: 0.5 }, ROOT)).toBeUndefined();
  expect(verifiedLocation({ ...row, progress: 0.5 }, ROOT)).toEqual({ root: ROOT, content: ROOT + "/Show.mkv" });
  expect(["/", "data", "/data/../etc", ROOT].map(validRoot)).toEqual([false, false, false, true]);
});

it.concurrent("publishes a receipt once and leaves no staging file", context => {
  const file = receipt(importState(context), "marker");
  publish(file, { root: ROOT });
  expect(() => publish(file, { root: "/other" })).toThrow("EEXIST");
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ root: ROOT });
  expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
});

it.concurrent("pins where a transfer is, under every hash, until told otherwise", context => {
  const dir = importState(context);
  const both = { ...row, infohash_v2: V2 };
  checkLocation(dir, both, { root: ROOT }, false);
  expect(existsSync(receipt(dir, "identity-" + V1))).toBe(false);
  checkLocation(dir, both, { root: ROOT }, true);
  // Content learned later is pinned beside the original folder.
  checkLocation(dir, both, { root: ROOT, content: ROOT + "/Show.mkv" }, true);
  for (const moved of [{ root: "/other" }, { root: ROOT, content: ROOT + "/Other.mkv" }]) {
    for (const hash of [V1, V2]) {
      expect(() => checkLocation(dir, { hash }, moved, false)).toThrow("Import location changed");
    }
  }
  checkLocation(dir, both, { root: ROOT, content: ROOT + "/Show.mkv" }, false);
});
