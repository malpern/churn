import { describe, expect, it } from "vitest";

import type { ProbeResult } from "../../src/media/plan.js";
import type { RemuxResult } from "../../src/media/remux.js";
import { DEFAULT_MIN_AGE_MS, PLAN_VERSION, restAfterPass, runMediaPass, type LibraryFile, type MediaState, type MediaWorkerDeps } from "../../src/media/worker.js";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const HOUR = 60 * 60_000;
const MOVIE = "/data/media/movies/Movie (2001)/Movie.mkv";
const EPISODE = "/data/media/tv/Show/Season 1/Show.S01E01.mkv";
const READY = "/data/media/movies/Ready (1990)/Ready.mp4";
const AV1 = "/data/media/movies/Av1 (2020)/Av1.mkv";

const mkv: ProbeResult = {
  format: { format_name: "matroska,webm", duration: "100" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" },
    { index: 1, codec_type: "audio", codec_name: "eac3", channels: 6 },
  ],
};
const mp4: ProbeResult = {
  format: { format_name: "mov,mp4", duration: "100" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" },
    { index: 1, codec_type: "audio", codec_name: "aac", channels: 2 },
  ],
};
const av1: ProbeResult = {
  format: { format_name: "matroska,webm", duration: "100" },
  streams: [{ index: 0, codec_type: "video", codec_name: "av1" }],
};

function file(path: string, ageMs = 2 * HOUR, size = 1000): LibraryFile {
  return { path, size, mtimeMs: NOW - ageMs };
}

function fake(options: {
  files: LibraryFile[];
  seeding?: string[];
  playing?: string[];
  remux?: (path: string) => RemuxResult;
  probes?: Record<string, ProbeResult>;
}) {
  const remuxed: string[] = [];
  const announced: Array<[string, string]> = [];
  const probed: string[] = [];
  const deps: MediaWorkerDeps = {
    listLibraryFiles: async () => options.files,
    seedingPaths: async () => options.seeding ?? [],
    playingPaths: async () => options.playing ?? [],
    probe: async (path) => {
      probed.push(path);
      const result = options.probes?.[path] ?? (path.endsWith(".mp4") ? mp4 : path === AV1 ? av1 : mkv);
      return result;
    },
    remux: async (path) => {
      remuxed.push(path);
      return options.remux?.(path) ?? { ok: true, output: path.replace(/\.mkv$/, ".mp4"), sidecars: [], warnings: [] };
    },
    announce: async (before, after) => void announced.push([before, after]),
    now: () => NOW,
    log: () => undefined,
  };
  return { deps, remuxed, announced, probed };
}

const empty: MediaState = { files: {} };

describe("media worker pass", () => {
  it("says what is waiting and what it leaves before it starts repackaging", async () => {
    const recent = EPISODE.replace("E01", "E02");
    const run = fake({ files: [file(EPISODE), file(MOVIE), file(READY), file(AV1), file(recent, 60_000)] });
    const reports: Array<{ pending: string[]; left: string[]; remuxed: number }> = [];
    const reportPending = async (pending: string[], left: string[]) =>
      void reports.push({ pending, left, remuxed: run.remuxed.length });
    await runMediaPass(empty, { ...run.deps, reportPending });
    expect(reports).toEqual([
      { pending: [EPISODE, MOVIE, recent], left: [READY, AV1], remuxed: 0 },
    ]);
  });

  it("goes straight on after a file, and rests when there is nothing to do", async () => {
    const interval = 5 * 60_000;
    const busy = await runMediaPass(empty, fake({ files: [file(EPISODE), file(MOVIE)] }).deps);
    expect(restAfterPass(busy, new Set(), NOW, interval)).toBe(0);
    const idle = await runMediaPass(empty, fake({ files: [file(READY)] }).deps);
    expect(restAfterPass(idle, new Set(), NOW, interval)).toBe(interval);
  });

  it("looks at a new file as soon as it is old enough", async () => {
    const almost = fake({ files: [file(EPISODE, DEFAULT_MIN_AGE_MS - 90_000), file(MOVIE, 60_000)] });
    expect(restAfterPass(await runMediaPass(empty, almost.deps), new Set(), NOW, 5 * 60_000)).toBe(90_000);
  });

  it("rests when the same file comes round again", async () => {
    const result = await runMediaPass(empty, fake({ files: [file(MOVIE)] }).deps);
    expect(restAfterPass(result, new Set(result.converted), NOW, 5 * 60_000)).toBe(5 * 60_000);
  });

  it("repackages one file per pass, announces it, and records the rest", async () => {
    const run = fake({ files: [file(EPISODE), file(MOVIE), file(READY), file(AV1)] });
    const result = await runMediaPass(empty, run.deps);

    expect(run.remuxed).toEqual([EPISODE]);
    expect(run.announced).toEqual([[EPISODE, EPISODE.replace(".mkv", ".mp4")]]);
    expect(result.converted).toEqual([EPISODE.replace(".mkv", ".mp4")]);
    expect(result.state.files[READY]?.status).toBe("direct");
    expect(result.state.files[AV1]).toMatchObject({ status: "swap", reasons: ["av1 video"] });
    // Left unrecorded, so the next pass takes it.
    expect(result.state.files[MOVIE]).toBeUndefined();
    expect(result.state.files[EPISODE]).toBeUndefined();
  });

  it("leaves files alone while a torrent seeds them, while they play, or while they are new", async () => {
    const run = fake({
      files: [file(MOVIE), file(EPISODE), file(READY.replace(".mp4", ".mkv"), 60_000)],
      seeding: ["/data/media/movies/Movie (2001)"],
      playing: [EPISODE],
    });
    const result = await runMediaPass(empty, run.deps);
    expect(run.probed).toEqual([]);
    expect(run.remuxed).toEqual([]);
    expect(result.waiting).toEqual({ seeding: 1, playing: 1, recent: 1 });
    expect(result.state.files).toEqual({});
  });

  it("leaves a file that someone starts while the others are being read", async () => {
    const run = fake({ files: [file(EPISODE), file(MOVIE)] });
    let asked = 0;
    const playingPaths = async () => (asked++ === 0 ? [] : [EPISODE]);
    const result = await runMediaPass(empty, { ...run.deps, playingPaths });
    expect(run.remuxed).toEqual([MOVIE]);
    expect(result.waiting.playing).toBe(1);
  });

  it("replaces nothing when it can no longer ask what is playing", async () => {
    const run = fake({ files: [file(EPISODE), file(READY)] });
    let asked = 0;
    const playingPaths = async () => {
      if (asked++ === 0) return [];
      throw new Error("busy");
    };
    const result = await runMediaPass(empty, { ...run.deps, playingPaths });
    expect(run.remuxed).toEqual([]);
    expect(Object.keys(result.state.files)).toEqual([READY]);
  });

  it("does not probe a file again until it changes", async () => {
    const first = fake({ files: [file(READY), file(AV1)] });
    const { state } = await runMediaPass(empty, first.deps);

    const second = fake({ files: [file(READY), file(AV1)] });
    await runMediaPass(state, second.deps);
    expect(second.probed).toEqual([]);

    const changed = fake({ files: [file(READY, 2 * HOUR, 2000), file(AV1)] });
    await runMediaPass(state, changed.deps);
    expect(changed.probed).toEqual([READY]);
  });

  it("drops records for files that are gone", async () => {
    const { state } = await runMediaPass(empty, fake({ files: [file(READY), file(AV1)] }).deps);
    const after = await runMediaPass(state, fake({ files: [file(READY)] }).deps);
    expect(Object.keys(after.state.files)).toEqual([READY]);
  });

  it("retries a failed repackage after a day, and gives up after three failures", async () => {
    const failing = () => ({ ok: false as const, problems: ["ffmpeg failed: boom"] });
    let state = (await runMediaPass(empty, fake({ files: [file(MOVIE)], remux: failing }).deps)).state;
    expect(state.files[MOVIE]).toMatchObject({ status: "failed", failures: 1, reasons: ["ffmpeg failed: boom"] });

    const tooSoon = fake({ files: [file(MOVIE)], remux: failing });
    await runMediaPass(state, tooSoon.deps);
    expect(tooSoon.remuxed).toEqual([]);

    for (const failures of [2, 3]) {
      const record = state.files[MOVIE]!;
      state = { files: { [MOVIE]: { ...record, checkedAt: new Date(NOW - 25 * HOUR).toISOString() } } };
      state = (await runMediaPass(state, fake({ files: [file(MOVIE)], remux: failing }).deps)).state;
      expect(state.files[MOVIE]?.failures).toBe(failures);
    }

    const record = state.files[MOVIE]!;
    const late = fake({ files: [file(MOVIE)], remux: failing });
    await runMediaPass(
      { files: { [MOVIE]: { ...record, checkedAt: new Date(NOW - 48 * HOUR).toISOString() } } },
      late.deps,
    );
    expect(late.remuxed).toEqual([]);
  });

  it("keeps going when the library cannot be told, and when a probe fails", async () => {
    const run = fake({ files: [file(MOVIE), file(AV1)] });
    run.deps.announce = async () => {
      throw new Error("Sonarr is down");
    };
    const probe = run.deps.probe;
    run.deps.probe = async (path) => {
      if (path === AV1) throw new Error("unreadable");
      return probe(path);
    };
    const result = await runMediaPass(empty, run.deps);
    expect(result.converted).toEqual([MOVIE.replace(".mkv", ".mp4")]);
    expect(result.state.files[AV1]).toBeUndefined();
  });

  it("stops the pass when qBittorrent cannot be asked, so nothing seeding is touched", async () => {
    const run = fake({ files: [file(MOVIE)] });
    run.deps.seedingPaths = async () => {
      throw new Error("qBittorrent is down");
    };
    await expect(runMediaPass(empty, run.deps)).rejects.toThrow("qBittorrent is down");
    expect(run.remuxed).toEqual([]);
  });
});

describe("planner version", () => {
  it("looks again at files an older planner recorded, and keeps current records", async () => {
    const signature = (path: string) => {
      const entry = file(path);
      return `${entry.size}:${Math.trunc(entry.mtimeMs)}`;
    };
    const previous: MediaState = {
      files: {
        [READY]: { signature: signature(READY), status: "direct", reasons: [], checkedAt: "2026-12-01T00:00:00Z" },
        [MOVIE]: {
          signature: signature(MOVIE),
          planVersion: PLAN_VERSION,
          status: "hold",
          reasons: ["kept"],
          checkedAt: "2026-12-01T00:00:00Z",
        },
      },
    };
    const run = fake({ files: [file(READY), file(MOVIE)] });
    const result = await runMediaPass(previous, run.deps);
    expect(run.probed).toEqual([READY]);
    expect(result.state.files[READY]?.planVersion).toBe(PLAN_VERSION);
    expect(result.state.files[MOVIE]?.reasons).toEqual(["kept"]);
  });
});
