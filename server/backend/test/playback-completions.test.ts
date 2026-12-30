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
      completeOnce(dir, session, "viewing", { position }, send);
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
    const finish = (key: string) => completeOnce(dir, "sam", key, { position: 42 }, send);
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "http", "rejected", 429));
    await expect(finish("rejected")).rejects.toMatchObject({ status: 429 });
    await finish("rejected");
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
    await expect(finish("timeout")).rejects.toMatchObject({ kind: "unreachable" });
    await expect(finish("timeout")).rejects.toMatchObject({ code: "viewing_uncertain" });
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("never repeats an ambiguous delivery even when watch state is unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (key: string) =>
      completeOnce(dir, "sam", key, { position: 42 }, send);
    for (const key of ["lost", "changed"]) {
      send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
      await expect(finish(key)).rejects.toMatchObject({ kind: "unreachable" });
    }
    await expect(finish("lost")).rejects.toMatchObject({ statusCode: 409 });
    await expect(finish("changed")).rejects.toMatchObject({ statusCode: 409 });
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("an open delivery cannot be stolen by a competing retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => {}).mockImplementationOnce(() => wait);
  const finish = () => completeOnce(dir, "sam", "id", { position: 42 }, send);
  const first = finish();
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await expect(finish()).rejects.toMatchObject({ statusCode: 409 });
    expect(send).toHaveBeenCalledOnce();
  } finally {
    release();
    await first;
    await rm(dir, { recursive: true, force: true });
  }
});


it("never delivers before directory durability and rolls back failed preparation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const sync = vi.fn((folder: string) => {
      if (folder === dir) throw new Error("unwritable");
    });
    await expect(completeOnce(dir, "sam", "key", {}, send, {
      limit: 10, expired: () => false, sync,
    })).rejects.toThrow("unwritable");
    expect(sync).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
    await completeOnce(dir, "sam", "key", {}, send);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("enforces a global quota without displacing a live session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-quota-"));
  try {
    const send = vi.fn(async () => {});
    const policy = { limit: 1, expired: (_hash: string) => false };
    const finish = (id: string) => completeOnce(dir, id, "same", {}, send, policy);
    await finish("first");
    await expect(finish("second")).rejects.toMatchObject({ statusCode: 507 });
    await finish("first");
    policy.expired = () => true;
    await finish("second");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reserves space for other sessions without losing confirmations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-reserved-"));
  try {
    const send = vi.fn(async () => {});
    const policy = { limit: 4, perSession: 1, expired: () => false };
    const finish = (owner: string, key: string) => completeOnce(dir, owner, key, {}, send, policy);
    await finish("sam", "a");
    await expect(finish("sam", "b")).rejects.toMatchObject({ statusCode: 507 });
    await finish("sam", "a");
    await finish("lee", "a");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
