import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  announceReplacement,
  createMediaStateStore,
  listVideoFiles,
  removeLeftoverParts,
  waitForLibraryScan,
} from "../../src/media/runtime.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tree(files: string[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "churn-media-"));
  dirs.push(root);
  for (const file of files) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), "x");
  }
  return root;
}

describe("media runtime", () => {
  it("lists video files, skipping hidden files and NAS folders", async () => {
    const root = await tree([
      "movies/A (2001)/A.mkv",
      "movies/A (2001)/A.eng.srt",
      "movies/A (2001)/.A.mp4.churn-part",
      "movies/#recycle/Old.mkv",
      "movies/@eaDir/A.mkv",
      "tv/Show/Season 1/Show.S01E01.MP4",
    ]);
    const files = await listVideoFiles([path.join(root, "movies"), path.join(root, "tv"), path.join(root, "missing")]);
    expect(files.map((file) => path.relative(root, file.path))).toEqual([
      "movies/A (2001)/A.mkv",
      "tv/Show/Season 1/Show.S01E01.MP4",
    ]);
    expect(files[0]?.size).toBe(1);
  });

  it("removes only hidden .churn-part leftovers", async () => {
    const root = await tree(["A/.A.mp4.churn-part", "A/A.mkv", "A/A.churn-part", "A/.A.eng.sup.churn-part"]);
    const removed = await removeLeftoverParts([root]);
    expect(removed.map((file) => path.basename(file)).sort()).toEqual([".A.eng.sup.churn-part", ".A.mp4.churn-part"]);
    expect((await readdir(path.join(root, "A"))).sort()).toEqual(["A.churn-part", "A.mkv"]);
  });

  it("stores state privately and survives a missing or broken file", async () => {
    const root = await tree([]);
    const store = createMediaStateStore(path.join(root, "state"));
    expect(await store.read()).toEqual({ files: {} });
    const state = { files: { "/a.mkv": { signature: "1:2", status: "direct" as const, reasons: [], checkedAt: "x" } } };
    await store.write(state);
    expect(await store.read()).toEqual(state);
    expect((await stat(store.file)).mode & 0o777).toBe(0o600);
    await writeFile(store.file, "{not json");
    expect(await store.read()).toEqual({ files: {} });
  });

  it("rescans the series or movie that owns the file, then refreshes Jellyfin", async () => {
    const calls: string[] = [];
    const owners = {
      listSeries: async () => [{ id: 7, path: "/data/media/tv/Show" }, { id: 8, path: "/data/media/tv/Show 2" }],
      listMovies: async () => [{ id: 3, path: "/data/media/movies/Movie (2001)/" }],
      runSonarrCommand: async (payload: Record<string, unknown>) => void calls.push(`sonarr ${JSON.stringify(payload)}`),
      runRadarrCommand: async (payload: Record<string, unknown>) => void calls.push(`radarr ${JSON.stringify(payload)}`),
      refreshJellyfin: async () => void calls.push("jellyfin"),
    };
    expect(await announceReplacement("/data/media/tv/Show 2/Season 1/E1.mp4", owners)).toBe("Sonarr series 8");
    expect(await announceReplacement("/data/media/movies/Movie (2001)/Movie.mp4", owners)).toBe("Radarr movie 3");
    expect(await announceReplacement("/data/media/movies/Other/Other.mp4", owners)).toBe("no arr");
    expect(calls).toEqual([
      'sonarr {"name":"RescanSeries","seriesId":8}',
      "jellyfin",
      'radarr {"name":"RescanMovie","movieId":3}',
      "jellyfin",
      "jellyfin",
    ]);
  });

  it("waits for Jellyfin's scan to end, but not for ever", async () => {
    let slept = 0;
    const sleep = async (ms: number) => void (slept += ms);
    const answers = [true, true, false];
    await waitForLibraryScan(async () => answers.shift() ?? false, sleep);
    expect(answers).toEqual([]);
    expect(slept).toBe(6_000);

    slept = 0;
    await waitForLibraryScan(async () => true, sleep);
    expect(slept).toBe(5 * 60_000);

    slept = 0;
    await waitForLibraryScan(async () => Promise.reject(new Error("down")), sleep);
    expect(slept).toBe(2_000);
  });
});
