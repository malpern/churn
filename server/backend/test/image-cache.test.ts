import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { createImageCache } from "../src/image-cache.js";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix + "-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("image cache", () => {
  it("prunes expired posters, abandoned writes and the oldest excess data", async () => {
    const cacheDir = tempDir("churn-prune");
    const now = 1_700_000_000_000;
    const abandoned = "a".repeat(64) + ".12.34.tmp";
    const active = "b".repeat(64) + ".56.78.tmp";
    for (const [file, age] of [
      ["expired.bin", 4000], ["old.bin", 900], ["fresh.bin", 300],
      [abandoned, 86_400_001], [active, 100], ["other.tmp", 86_400_001],
    ] as const) {
      const name = path.join(cacheDir, file);
      writeFileSync(name, "12345");
      const date = new Date(now - age);
      utimesSync(name, date, date);
    }
    const cache = createImageCache({ cacheDir, maxAgeMs: 1000, maxDiskBytes: 5, now: () => now });
    await cache.prune();
    expect(readdirSync(cacheDir).sort()).toEqual(["fresh.bin", active, "other.tmp"].sort());
  });

  it("dedupes concurrent loads, persists to disk, and expires by maxAge", async () => {
    const cacheDir = tempDir("churn-image-cache-unit");
    const now = { offsetMs: 0 };
    const wallNow = () => 1_700_000_000_000 + now.offsetMs;
    let loads = 0;
    const loader = async () => {
      loads += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { body: Buffer.from(`image-${loads}`), contentType: "image/png" };
    };

    const first = createImageCache({ cacheDir, now: wallNow, maxAgeMs: 1_000 });
    const [a, b] = await Promise.all([first.getOrLoad("k", loader), first.getOrLoad("k", loader)]);
    expect(loads).toBe(1);
    expect(a?.body.toString()).toBe("image-1");
    expect(b?.body.toString()).toBe("image-1");

    await first.getOrLoad("k", loader);
    expect(loads).toBe(1);

    // Disk expiry uses mtime. Match it to the test clock, independent of the host date.
    const [file] = readdirSync(cacheDir);
    const stored = new Date(wallNow());
    utimesSync(path.join(cacheDir, file!), stored, stored);
    now.offsetMs = 900;
    const second = createImageCache({ cacheDir, now: wallNow, maxAgeMs: 1_000 });
    const fromDisk = await second.getOrLoad("k", loader);
    expect(fromDisk?.body.toString()).toBe("image-1");
    expect(fromDisk?.contentType).toBe("image/png");
    expect(loads).toBe(1);

    now.offsetMs += 200;
    const afterExpiry = await second.getOrLoad("k", loader);
    expect(afterExpiry?.body.toString()).toBe("image-2");
    expect(loads).toBe(2);
  });

  it("caps concurrent upstream loads while memory hits bypass the limit", async () => {
    const cache = createImageCache({ cacheDir: tempDir("churn-image-cap"), maxConcurrentLoads: 2 });
    let active = 0;
    let peak = 0;
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let twoStarted!: () => void;
    const startedTwo = new Promise<void>((resolve) => {
      twoStarted = resolve;
    });

    await cache.getOrLoad("warm", async () => ({
      body: Buffer.from("warm"),
      contentType: "image/png",
    }));
    const pending = Array.from({ length: 8 }, (_, i) =>
      cache.getOrLoad(`cold-${i}`, async () => {
        active += 1;
        peak = Math.max(peak, active);
        if (active === 2) twoStarted();
        try {
          await gate;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return { body: Buffer.from(`cold-${i}`), contentType: "image/jpeg" };
        } finally {
          active -= 1;
        }
      }),
    );

    // While 2 upstream slots are occupied, a cached poster resolves immediately.
    await startedTwo;
    const warmHit = await cache.getOrLoad("warm", async () => {
      throw new Error("warm key should not hit upstream");
    });
    expect(warmHit?.body.toString()).toBe("warm");
    expect(active).toBe(2);
    releaseSlow();

    const results = await Promise.all(pending);
    expect(results.map((r) => r?.body.toString())).toEqual(
      Array.from({ length: 8 }, (_, i) => `cold-${i}`),
    );
    expect(peak).toBeLessThanOrEqual(2);
  });
});
