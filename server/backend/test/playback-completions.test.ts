import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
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

it("an open delivery cannot be stolen after five minutes", async () => {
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


it.each(["", "0partial"])("ignores interrupted private preparation files (%s)", async (contents) => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    await completeOnce(dir, "sam", "initial", {}, send);
    const [folder] = await readdir(join(dir, "playback-completions"));
    await writeFile(join(dir, "playback-completions", folder!, ".prepare-abandoned"), contents);
    await completeOnce(dir, "sam", "retry", {}, send);
    await completeOnce(dir, "sam", "retry", {}, send);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
