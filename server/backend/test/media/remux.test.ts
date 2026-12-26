import { describe, expect, it } from "vitest";

import { planMedia, type ProbeResult, type ProbeStream } from "../../src/media/plan.js";
import {
  chaptersMetadata,
  checkRemux,
  isSeedingFrom,
  remuxArgs,
  remuxFile,
  remuxOutputs,
  type RemuxDeps,
} from "../../src/media/remux.js";

const DIR = "/data/media/tv/Show/Season 1";
const SOURCE = `${DIR}/Show.S01E01.mkv`;

const streams: ProbeStream[] = [
  { index: 0, codec_type: "video", codec_name: "hevc", pix_fmt: "yuv420p10le" },
  { index: 1, codec_type: "audio", codec_name: "dts", channels: 6 },
  { index: 2, codec_type: "audio", codec_name: "aac", channels: 2 },
  { index: 3, codec_type: "subtitle", codec_name: "subrip" },
  { index: 4, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "eng" } },
  { index: 5, codec_type: "subtitle", codec_name: "hdmv_pgs_subtitle", tags: { language: "eng" } },
];
const plan = planMedia(
  { format: { format_name: "matroska,webm", duration: "1300" }, streams },
  "Show.S01E01.mkv",
);

function goodOutput(overrides: Partial<ProbeResult> = {}): ProbeResult {
  return {
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "1300.4" },
    streams: [
      { index: 0, codec_type: "video", codec_name: "hevc", codec_tag_string: "hvc1" },
      { index: 1, codec_type: "audio", codec_name: "eac3" },
      { index: 2, codec_type: "audio", codec_name: "aac" },
      { index: 3, codec_type: "subtitle", codec_name: "mov_text" },
    ],
    ...overrides,
  };
}

/** In-memory files; records every call. */
function fakeDeps(options: { existing?: string[]; output?: ProbeResult; ffmpegFails?: boolean } = {}) {
  const files = new Set([SOURCE, ...(options.existing ?? [])]);
  const written = new Map<string, string>();
  const calls: string[] = [];
  let ffmpegArgs: string[] = [];
  const deps: RemuxDeps = {
    async runFfmpeg(args) {
      ffmpegArgs = args;
      calls.push("ffmpeg");
      if (options.ffmpegFails) {
        throw new Error("exit 1");
      }
      for (const [position, arg] of args.entries()) {
        if (arg.endsWith(".churn-part") && args[position - 1] !== "-i") {
          files.add(arg);
        }
      }
    },
    async nameTracks() {
      calls.push("name tracks");
      return 0;
    },
    async probe(file) {
      calls.push(`probe ${file}`);
      return options.output ?? goodOutput();
    },
    async exists(file) {
      return files.has(file);
    },
    async writeFile(file, contents) {
      calls.push(`write ${file}`);
      written.set(file, contents);
      files.add(file);
    },
    async rename(from, to) {
      calls.push(`rename ${from} -> ${to}`);
      files.delete(from);
      files.add(to);
    },
    async unlink(file) {
      calls.push(`unlink ${file}`);
      files.delete(file);
    },
  };
  return { deps, files, calls, written, args: () => ffmpegArgs };
}

describe("remux", () => {
  it("names hidden temporaries and numbered subtitle sidecars", () => {
    const outputs = remuxOutputs(SOURCE, plan);
    expect(outputs.output).toBe(`${DIR}/Show.S01E01.mp4`);
    expect(outputs.temporary).toBe(`${DIR}/.Show.S01E01.mp4.churn-part`);
    expect(outputs.sidecars.map((sidecar) => sidecar.output)).toEqual([
      `${DIR}/Show.S01E01.eng.sup`,
      `${DIR}/Show.S01E01.eng.2.sup`,
    ]);
  });

  it("builds an ffmpeg command that copies video and converts only what it must", () => {
    const outputs = remuxOutputs(SOURCE, plan);
    const args = remuxArgs(SOURCE, plan, outputs);
    const text = args.join(" ");
    expect(text).toContain("-map 0:0 -map 0:1 -map 0:2 -map 0:3 -map_metadata 0 -map_chapters 0");
    expect(text).toContain("-c:v copy -tag:v hvc1");
    expect(text).toContain("-c:a:0 eac3 -b:a:0 640000 -ac:a:0 6 -c:a:1 copy");
    expect(text).toContain("-c:s mov_text");
    expect(text).toContain(`-movflags +faststart -f mp4 ${outputs.temporary}`);
    expect(text).toContain(`-map 0:4 -c:s copy -f sup ${outputs.sidecars[0]?.temporary}`);
    expect(text).not.toContain("dovi_rpu");
  });

  it("refuses plans that are not a remux", () => {
    const direct = planMedia({ format: { format_name: "mp4" }, streams: [] }, "a.mp4");
    expect(() => remuxArgs("a.mp4", direct, remuxOutputs("a.mp4", direct))).toThrow(/not a remux/);
  });

  it("checks the output against the plan", () => {
    expect(checkRemux(plan, goodOutput())).toEqual([]);
    expect(checkRemux(plan, goodOutput({ format: { format_name: "matroska", duration: "900" } }))).toEqual([
      "output is matroska, not MP4",
      "duration 900.0s, source 1300.0s",
    ]);
    const missingAudio = goodOutput();
    missingAudio.streams = missingAudio.streams?.filter((stream) => stream.codec_name !== "aac");
    expect(checkRemux(plan, missingAudio)).toEqual(["expected 2 audio streams, found 1"]);
  });

  it("still delivers a file whose track names couldn't be written, and says so", async () => {
    const named = { ...plan, audio: plan.audio.map((track, i) => (i === 1 ? { ...track, title: "Commentary" } : track)) };
    const result = await remuxFile(SOURCE, named, fakeDeps().deps);
    expect(result).toMatchObject({
      ok: true,
      warnings: ["only 0 of 1 audio track names will show in Apple's players"],
    });
  });

  it("puts the MP4 and sidecars in place, then removes the source", async () => {
    const fake = fakeDeps();
    const result = await remuxFile(SOURCE, plan, fake.deps);
    expect(result).toEqual({
      ok: true,
      output: `${DIR}/Show.S01E01.mp4`,
      sidecars: [`${DIR}/Show.S01E01.eng.sup`, `${DIR}/Show.S01E01.eng.2.sup`],
      warnings: [],
    });
    expect([...fake.files].sort()).toEqual([
      `${DIR}/Show.S01E01.eng.2.sup`,
      `${DIR}/Show.S01E01.eng.sup`,
      `${DIR}/Show.S01E01.mp4`,
    ]);
    // The source goes only after the MP4 is in place.
    expect(fake.calls.at(-2)).toBe(`rename ${DIR}/.Show.S01E01.mp4.churn-part -> ${DIR}/Show.S01E01.mp4`);
    expect(fake.calls.at(-1)).toBe(`unlink ${SOURCE}`);
  });

  it("never overwrites an existing file", async () => {
    const fake = fakeDeps({ existing: [`${DIR}/Show.S01E01.mp4`] });
    const result = await remuxFile(SOURCE, plan, fake.deps);
    expect(result).toEqual({ ok: false, problems: ["Show.S01E01.mp4 already exists"] });
    expect(fake.calls).toEqual([]);
  });

  it("keeps the source and cleans up when ffmpeg fails", async () => {
    const fake = fakeDeps({ ffmpegFails: true });
    const result = await remuxFile(SOURCE, plan, fake.deps);
    expect(result).toMatchObject({ ok: false, problems: ["ffmpeg failed: exit 1"] });
    expect([...fake.files]).toEqual([SOURCE]);
  });

  it("keeps the source and cleans up when the output fails its check", async () => {
    const fake = fakeDeps({ output: goodOutput({ format: { format_name: "mp4", duration: "10" } }) });
    const result = await remuxFile(SOURCE, plan, fake.deps);
    expect(result).toMatchObject({ ok: false });
    expect([...fake.files]).toEqual([SOURCE]);
    expect(fake.calls.some((call) => call.startsWith("rename"))).toBe(false);
  });

  it("replaces an MP4 being retagged in one rename", async () => {
    const source = `${DIR}/Movie.mp4`;
    const retag = planMedia(
      {
        format: { format_name: "mov,mp4", duration: "100" },
        streams: [{ index: 0, codec_type: "video", codec_name: "hevc", codec_tag_string: "hev1" }],
      },
      "Movie.mp4",
    );
    const calls: string[] = [];
    const result = await remuxFile(source, retag, {
      runFfmpeg: async () => undefined,
      nameTracks: async () => 0,
      probe: async () => ({
        format: { format_name: "mov,mp4", duration: "100" },
        streams: [{ index: 0, codec_type: "video", codec_tag_string: "hvc1" }],
      }),
      exists: async (file) => file === source,
      writeFile: async () => undefined,
      rename: async (from, to) => void calls.push(`rename ${from} -> ${to}`),
      unlink: async (file) => void calls.push(`unlink ${file}`),
    });
    expect(result).toMatchObject({ ok: true, output: source });
    expect(calls).toEqual([`rename ${DIR}/.Movie.mp4.churn-part -> ${source}`]);
  });

  it("knows when a torrent is seeding from a library file", () => {
    const torrents = ["/data/media/movies/Movie (2001)", `${DIR}/Show.S01E02.mkv`, ""];
    expect(isSeedingFrom("/data/media/movies/Movie (2001)/Movie.mkv", torrents)).toBe(true);
    expect(isSeedingFrom(`${DIR}/Show.S01E02.mkv`, torrents)).toBe(true);
    expect(isSeedingFrom(SOURCE, torrents)).toBe(false);
    expect(isSeedingFrom("/data/media/movies/Movie (2001) Extended/Movie.mkv", torrents)).toBe(false);
    expect(isSeedingFrom(SOURCE, ["/data/torrents/tv/Show.S01E01.mkv"])).toBe(false);
  });
});

describe("chapters", () => {
  const chaptered = planMedia(
    {
      format: { format_name: "matroska,webm", duration: "1300" },
      streams: [
        { index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" },
        { index: 1, codec_type: "audio", codec_name: "aac", channels: 2 },
      ],
      chapters: [
        { time_base: "1/1000000000", start: 43_000_000, end: 82_250_000_000, tags: { title: "" } },
        { time_base: "1/1000000000", start: 82_250_000_000, end: 1_300_000_000_000, tags: { title: "Act=2; #1 \\ok" } },
      ],
    },
    "Show.S01E01.mkv",
  );
  const withTrack = (overrides: Partial<ProbeResult> = {}): ProbeResult =>
    goodOutput({
      streams: [
        { index: 0, codec_type: "video", codec_name: "h264" },
        { index: 1, codec_type: "audio", codec_name: "aac" },
        { index: 2, codec_type: "data", codec_name: "bin_data", codec_tag_string: "text" },
      ],
      ...overrides,
    });

  it("writes every chapter titled, escaped, as ffmetadata", () => {
    expect(chaptersMetadata(chaptered.chapters)).toBe(
      [
        ";FFMETADATA1",
        "[CHAPTER]",
        "TIMEBASE=1/1000000000",
        "START=43000000",
        "END=82250000000",
        "title=Chapter 1",
        "[CHAPTER]",
        "TIMEBASE=1/1000000000",
        "START=82250000000",
        "END=1300000000000",
        "title=Act\\=2\\; \\#1 \\\\ok",
        "",
      ].join("\n"),
    );
  });

  it("feeds the chapters to ffmpeg as a second input", () => {
    const outputs = remuxOutputs(SOURCE, chaptered);
    expect(outputs.chapters).toBe(`${DIR}/.Show.S01E01.chapters.churn-part`);
    const args = remuxArgs(SOURCE, chaptered, outputs);
    expect(args.slice(4, 10)).toEqual(["-i", SOURCE, "-f", "ffmetadata", "-i", outputs.chapters]);
    expect(args[args.indexOf("-map_chapters") + 1]).toBe("1");
    expect(remuxArgs(SOURCE, plan, remuxOutputs(SOURCE, plan))).not.toContain("ffmetadata");
  });

  it("writes the metadata first and removes it afterwards", async () => {
    const { deps, files, calls, written } = fakeDeps({ output: withTrack() });
    const result = await remuxFile(SOURCE, chaptered, deps);
    expect(result).toMatchObject({ ok: true });
    const metadata = `${DIR}/.Show.S01E01.chapters.churn-part`;
    expect(calls[0]).toBe(`write ${metadata}`);
    expect(written.get(metadata)).toContain("title=Chapter 1");
    expect(files.has(metadata)).toBe(false);
  });

  it("refuses an output without the chapter track, and cleans up", async () => {
    const { deps, files } = fakeDeps({ output: goodOutput({ streams: withTrack().streams?.slice(0, 2) }) });
    const result = await remuxFile(SOURCE, chaptered, deps);
    expect(result).toEqual({ ok: false, problems: ["no chapter track Apple players can read"] });
    expect([...files]).toEqual([SOURCE]);
  });
});
