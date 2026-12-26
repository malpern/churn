import { execFileSync } from "node:child_process";
import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ffmpegRemuxDeps, probeFile } from "../../src/media/ffmpeg.js";
import { planMedia } from "../../src/media/plan.js";
import { remuxFile } from "../../src/media/remux.js";
import { readTrackNames } from "../../src/media/track-names.js";

function hasTool(name: string): boolean {
  try {
    execFileSync(name, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const ffmpegAvailable = hasTool("ffmpeg") && hasTool("ffprobe");
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** First top-level MP4 atoms, to check that `moov` comes before `mdat`. */
async function topAtoms(file: string): Promise<string[]> {
  const handle = await open(file, "r");
  const atoms: string[] = [];
  try {
    let offset = 0;
    const header = Buffer.alloc(8);
    while (atoms.length < 6) {
      const { bytesRead } = await handle.read(header, 0, 8, offset);
      if (bytesRead < 8) break;
      const size = header.readUInt32BE(0);
      atoms.push(header.toString("latin1", 4, 8));
      if (size < 8) break;
      offset += size;
    }
  } finally {
    await handle.close();
  }
  return atoms;
}

describe.skipIf(!ffmpegAvailable)("remux with real ffmpeg", () => {
  it("turns an MKV with DTS audio and SRT subtitles into a fast-start MP4", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "churn-remux-"));
    dirs.push(dir);
    const source = path.join(dir, "Clip.S01E01.mkv");
    const srt = path.join(dir, "subs.srt");
    await writeFile(srt, "1\n00:00:00,500 --> 00:00:02,000\nHello\n");
    execFileSync("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x180:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3:sample_rate=48000",
      "-i", srt,
      "-map", "0:v", "-map", "1:a", "-map", "2:s",
      "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "dca", "-strict", "-2", "-ac", "2",
      "-c:s", "srt",
      source,
    ]);

    const plan = planMedia(await probeFile(source), path.basename(source));
    expect(plan.verdict).toBe("remux");

    const result = await remuxFile(source, plan, ffmpegRemuxDeps({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }));
    expect(result).toMatchObject({ ok: true, output: path.join(dir, "Clip.S01E01.mp4") });
    expect((await readdir(dir)).sort()).toEqual(["Clip.S01E01.mp4", "subs.srt"]);

    const output = await probeFile(path.join(dir, "Clip.S01E01.mp4"));
    const codecs = (output.streams ?? []).map((stream) => `${stream.codec_type}:${stream.codec_name}`);
    expect(codecs).toEqual(["video:h264", "audio:eac3", "subtitle:mov_text"]);
    expect(planMedia(output, "Clip.S01E01.mp4").verdict).toBe("direct");

    const atoms = await topAtoms(path.join(dir, "Clip.S01E01.mp4"));
    expect(atoms.indexOf("moov")).toBeGreaterThan(-1);
    expect(atoms.indexOf("moov")).toBeLessThan(atoms.indexOf("mdat"));
  });
  it("keeps untitled chapters as a chapter track Apple players read", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "churn-remux-"));
    dirs.push(dir);
    const source = path.join(dir, "Movie.mkv");
    const metadata = path.join(dir, "chapters.txt");
    // No title lines: ffmpeg 5.1 then wrote a chapter reference but no chapter track.
    await writeFile(
      metadata,
      ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1500\nEND=3000\n",
    );
    execFileSync("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=3:size=320x180:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=3:sample_rate=48000",
      "-i", metadata,
      "-map", "0:v", "-map", "1:a", "-map_chapters", "2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
      source,
    ]);
    const before = await probeFile(source);
    expect(before.chapters?.map((chapter) => chapter.tags?.title)).toEqual([undefined, undefined]);

    const plan = planMedia(before, "Movie.mkv");
    const result = await remuxFile(source, plan, ffmpegRemuxDeps({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" }));
    expect(result).toMatchObject({ ok: true });
    expect((await readdir(dir)).sort()).toEqual(["Movie.mp4", "chapters.txt"]);

    const output = await probeFile(path.join(dir, "Movie.mp4"));
    expect(output.chapters?.map((chapter) => chapter.tags?.title)).toEqual(["Chapter 1", "Chapter 2"]);
    expect(planMedia(output, "Movie.mp4").verdict).toBe("direct");
  });

  /** An MKV with the film's sound and one or two more tracks. */
  async function filmWithCommentary(dir: string, name: string, extra: string[] = []): Promise<string> {
    const source = path.join(dir, name);
    execFileSync("ffmpeg", [
      "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=2:size=64x64:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=2:sample_rate=48000",
      "-f", "lavfi", "-i", "sine=frequency=880:duration=2:sample_rate=48000",
      "-map", "0:v", "-map", "1:a", "-map", "2:a",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
      "-metadata:s:a:1", "title=Commentary by Zoë",
      ...extra,
      source,
    ]);
    return source;
  }
  const tools = ffmpegRemuxDeps({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
  const audioTags = async (file: string) =>
    (await probeFile(file)).streams?.filter((stream) => stream.codec_type === "audio").map((stream) => stream.tags);

  it("keeps a commentary's name where Jellyfin and Apple's players each look", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "churn-remux-"));
    dirs.push(dir);
    const source = await filmWithCommentary(dir, "Film.mkv");

    const result = await remuxFile(source, planMedia(await probeFile(source), "Film.mkv"), tools);
    expect(result).toMatchObject({ ok: true });

    const output = path.join(dir, "Film.mp4");
    const tags = await audioTags(output);
    expect(tags?.map((entry) => entry?.handler_name)).toEqual(["SoundHandler", "Commentary by Zoë"]);
    const bytes = await readFile(output);
    const at = bytes.indexOf("titl", 0, "latin1");
    expect(bytes.readUInt32BE(at + 4)).toBe(0);
    expect(bytes.subarray(at + 10, bytes.indexOf(0, at + 10)).toString("utf8")).toBe("Commentary by Zoë");
    // Nothing else moved: every frame of every track still decodes.
    execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", output, "-map", "0:v", "-map", "0:a", "-f", "null", "-"]);
    expect(planMedia(await probeFile(output), "Film.mp4").verdict).toBe("direct");
  });

  it("mends an MP4 whose track names no player reads, once", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "churn-remux-"));
    dirs.push(dir);
    const film = await filmWithCommentary(dir, "Film.mp4");
    expect((await readTrackNames(film)).filter(Boolean)).toEqual(["Commentary by Zoë"]);

    const plan = planMedia(await probeFile(film), "Film.mp4");
    expect(plan).toMatchObject({ verdict: "remux", reasons: ["audio track names players can't read"] });
    expect(await remuxFile(film, plan, tools)).toMatchObject({ ok: true, output: film, warnings: [] });
    expect((await audioTags(film))?.[1]?.handler_name).toBe("Commentary by Zoë");
    expect((await readdir(dir))).toEqual(["Film.mp4"]);
    expect(planMedia(await probeFile(film), "Film.mp4").verdict).toBe("direct");
  });
});
