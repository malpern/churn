import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPendingMediaLookup, writePendingMedia } from "../../src/media/pending.js";

const MINUTE = 60_000;
const NEW = "/data/media/tv/Show/S01E01.mkv";
const OLD = "/data/media/tv/Show/S00E01.avi";

describe("files the media worker will repackage soon", () => {
  let dir: string;
  let now: number;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "churn-pending-"));
    now = Date.parse("2027-01-02T12:00:00Z");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const pass = (files: string[], left: string[] = []) =>
    writePendingMedia(dir, { passStartedAt: now, writtenAt: now, files, left });

  it("holds nothing up without a worker", () => {
    expect(createPendingMediaLookup(dir, () => now)(NEW)).toBe(false);
  });

  it("waits for a file in the queue, and lets one the worker leaves alone go at once", async () => {
    await pass([NEW], [OLD]);
    const pending = createPendingMediaLookup(dir, () => now);
    expect(pending(NEW)).toBe(true);
    expect(pending(OLD)).toBe(false);
  });

  it("waits a little after a file is done, for Jellyfin to read it again", async () => {
    await pass([NEW]);
    const pending = createPendingMediaLookup(dir, () => now);
    expect(pending(NEW)).toBe(true);
    now += MINUTE;
    await pass([], [NEW]);
    expect(pending(NEW)).toBe(true);
    now += 2 * MINUTE;
    expect(pending(NEW)).toBe(false);
  });

  it("waits for the next pass to look at a file newer than the last, and no longer", async () => {
    await pass([], [OLD]);
    now += MINUTE;
    const pending = createPendingMediaLookup(dir, () => now);
    expect(pending(NEW)).toBe(true);
    now += 3 * MINUTE;
    expect(pending(NEW)).toBe(true);
    await pass([], [OLD]);
    expect(pending(NEW)).toBe(false);
  });

  it("stops waiting for a worker that has stopped", async () => {
    await pass([NEW]);
    now += 61 * MINUTE;
    expect(createPendingMediaLookup(dir, () => now)(NEW)).toBe(false);
  });
});
