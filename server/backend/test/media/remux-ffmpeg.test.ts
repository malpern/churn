import { execFileSync } from "node:child_process";
import { mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ffmpegRemuxDeps, probeFile } from "../../src/media/ffmpeg.js";
import { planMedia } from "../../src/media/plan.js";
import { remuxFile } from "../../src/media/remux.js";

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
});
