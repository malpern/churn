import { expect, it } from "vitest";

import { aliasConflict, confirmedTransfer, identities, listingId, magnetTopic, queueEntries, queueIndex, rawMatches, splitTags, ticketCount, transferId } from "../src/transfer-identity.js";

const V1 = "a".repeat(40);
const V2 = "b".repeat(64);
/** qBittorrent may show a v2 torrent under the first 40 characters of its hash. */
const TRUNCATED = V2.slice(0, 40);

it.concurrent("reads only real hashes", () => {
  expect(transferId(` ${V1.toUpperCase()} `)).toBe(V1);
  expect(transferId(V2)).toBe(V2);
  for (const value of ["0".repeat(40), "0".repeat(64), "a".repeat(41), "g".repeat(40), "", undefined, 5 as never]) {
    expect(transferId(value)).toBeUndefined();
  }
  expect(identities({ hash: V1, infohash_v1: "0".repeat(40), infohash_v2: V2 })).toEqual([V1, V2]);
});

it.concurrent("reads magnet topics in hex, base32 and v2 form", () => {
  // The same 20 bytes, written both ways.
  expect(magnetTopic("urn:btih:" + "K".repeat(32))).toBe("5294a".repeat(8));
  expect(magnetTopic("urn:btih:" + V1.toUpperCase())).toBe(V1);
  expect(magnetTopic("urn:btmh:1220" + V2)).toBe(V2);
  expect(listingId("K".repeat(32))).toBe("5294a".repeat(8));
  expect(listingId(V1)).toBe(V1);
  for (const topic of ["urn:btih:abc", "urn:btih:" + "0".repeat(40), "urn:btih:" + V2, "urn:btmh:1220abc", "urn:btmh:" + V2, V1]) {
    expect(magnetTopic(topic)).toBeUndefined();
  }
  expect(listingId(undefined)).toBeUndefined();
});

it.concurrent("lets only an explicit alias disprove a match", () => {
  expect(aliasConflict({ hash: V1 }, V1)).toBe(false);
  expect(aliasConflict({ hash: V1, infohash_v1: V1 }, "c".repeat(40))).toBe(true);
  expect(aliasConflict({ hash: V1, infohash_v2: V2 }, "c".repeat(64))).toBe(true);
  // A truncated v2 handle is not a v1 hash.
  expect(aliasConflict({ hash: TRUNCATED, infohash_v2: V2 }, TRUNCATED)).toBe(true);
  expect(aliasConflict({ hash: TRUNCATED, infohash_v2: V2 }, V2)).toBe(false);
  expect(aliasConflict({ hash: V1 })).toBe(false);
});

it.concurrent("needs a usable state and a hash to confirm a transfer", () => {
  expect(confirmedTransfer({ hash: V1, state: "stalledDL" })).toBe(true);
  expect(confirmedTransfer({ infohash_v2: V2, state: "metaDL" })).toBe(true);
  for (const row of [{ hash: V1, state: "error" }, { hash: V1, state: "missingFiles" }, { hash: V1 }, { state: "uploading" }]) {
    expect(confirmedTransfer(row)).toBe(false);
  }
});

it.concurrent("counts every claimant, even in malformed rows it will not decode", () => {
  const good = { hash: V1, tags: "churn-direct, ticket" };
  const malformed = { hash: V1, infohash_v1: 5, tags: "ticket" };
  const queue = [good, malformed, null, "text", { hash: V2, tags: null }, { tags: "ticket-2" }];
  expect(queueEntries(queue)).toEqual([good, { hash: V2, tags: null }, { tags: "ticket-2" }]);
  expect(ticketCount(queue, "ticket")).toBe(2);
  expect(rawMatches(queue, [V1])).toEqual([good, malformed]);
  for (const read of [queueEntries({}), rawMatches(undefined, [V1])]) expect(read).toEqual([]);
  expect(ticketCount("ticket", "ticket")).toBe(0);
  expect(splitTags(" a,, b ,")).toEqual(["a", "b"]);
});

it.concurrent("indexes a transfer once under all its hashes", () => {
  const { counts, tickets } = queueIndex([
    { hash: V1, infohash_v1: V1, infohash_v2: V2, tags: "one,two" }, { hash: V2 }, null as never,
  ]);
  expect(counts).toEqual(new Map([[V1, 1], [V2, 2]]));
  expect(tickets).toEqual(new Set(["one", "two"]));
});
