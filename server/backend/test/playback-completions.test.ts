import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";

import { completeOnce } from "../src/playback-completions.js";
import { UpstreamError } from "../src/errors.js";

it("keeps concurrent retries separate by pairing and rejects a changed payload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (session: string, position = 5) =>
      completeOnce(dir, session, "viewing", { position }, send, async () => "previous");
    const results = await Promise.allSettled([finish("sam"), finish("sam")]);
    expect(results.some(result => result.status === "fulfilled")).toBe(true);
    await finish("sam");
    expect(send).toHaveBeenCalledTimes(1);
    await expect(finish("sam", 7)).rejects.toMatchObject({ statusCode: 409 });
    await finish("lee");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("distinguishes explicit rejection from a lost upstream response", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (key: string) => completeOnce(dir, "sam", key, { position: 42 }, send, async () => "previous");
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "http", "rejected", 429));
    await expect(finish("rejected")).rejects.toMatchObject({ status: 429 });
    await finish("rejected");
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
    await expect(finish("timeout")).rejects.toMatchObject({ kind: "unreachable" });
    await expect(finish("timeout")).rejects.toMatchObject({ code: "viewing_pending" });
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("recovers a dropped delivery after restart only if the original watch state is unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    let now = 0;
    let progress = "previous";
    const send = vi.fn(async () => {});
    const finish = (key: string) =>
      completeOnce(dir, "sam", key, { position: 42 }, send, async () => progress, () => now);
    for (const key of ["lost", "changed"]) {
      send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
      await expect(finish(key)).rejects.toMatchObject({ kind: "unreachable" });
    }
    now += 900_000;
    await finish("lost");
    await finish("lost");
    progress = "newer";
    await expect(finish("changed")).rejects.toMatchObject({ code: "viewing_superseded" });
    progress = "previous";
    await expect(finish("changed")).rejects.toMatchObject({ code: "viewing_superseded" });
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
