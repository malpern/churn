import path from "node:path";

import { NAME_PADDING } from "./track-names.js";
import { hasChapterTrack, type MediaPlan, type PlanChapter, type ProbeResult } from "./plan.js";

/**
 * Turn a `remux` plan into ffmpeg arguments and replace the library file with
 * the result, safely:
 *
 * - The MP4 and any `.sup` subtitle files are written under hidden temporary
 *   names (Jellyfin skips dot files), checked with ffprobe, then renamed into
 *   place. Jellyfin never sees a half-written file.
 * - An existing file is never overwritten.
 * - The source is removed only after the MP4 is in place. Callers must not
 *   pass a file a torrent is seeding from (see `isSeedingFrom`).
 */

export interface RemuxOutputs {
  /** Final MP4 path. */
  output: string;
  /** Hidden temporary MP4 path, renamed to `output` once checked. */
  temporary: string;
  /** PGS subtitles: hidden temporary `.sup` path and its final path. */
  sidecars: Array<{ temporary: string; output: string; index: number }>;
  /** Hidden ffmetadata file carrying the chapters, when there are any. */
  chapters?: string;
}

export function remuxOutputs(source: string, plan: MediaPlan): RemuxOutputs {
  const dir = path.dirname(source);
  const stem = path.basename(source, path.extname(source));
  const used = new Map<string, number>();
  const sidecars = plan.imageSubtitles.map((subtitle) => {
    const parts = [stem, subtitle.language ?? "und", ...(subtitle.forced ? ["forced"] : [])];
    const key = parts.join(".");
    const count = (used.get(key) ?? 0) + 1;
    used.set(key, count);
    const name = `${count > 1 ? `${key}.${count}` : key}.sup`;
    return {
      index: subtitle.index,
      output: path.join(dir, name),
      temporary: path.join(dir, `.${name}.churn-part`),
    };
  });
  return {
    output: path.join(dir, `${stem}.mp4`),
    temporary: path.join(dir, `.${stem}.mp4.churn-part`),
    sidecars,
    ...(plan.chapters.length > 0 ? { chapters: path.join(dir, `.${stem}.chapters.churn-part`) } : {}),
  };
}

/** The plan's chapters as an ffmetadata file. */
export function chaptersMetadata(chapters: PlanChapter[]): string {
  const escape = (value: string) => value.replace(/[=;#\\\n]/g, (character) => `\\${character}`);
  const lines = [";FFMETADATA1"];
  for (const chapter of chapters) {
    lines.push(
      "[CHAPTER]",
      `TIMEBASE=${chapter.timeBase}`,
      `START=${chapter.start}`,
      `END=${chapter.end}`,
      `title=${escape(chapter.title)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function remuxArgs(source: string, plan: MediaPlan, outputs: RemuxOutputs): string[] {
  const video = plan.video;
  if (plan.verdict !== "remux" || !video) {
    throw new Error(`not a remux plan (${plan.verdict})`);
  }
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-i", source];
  if (outputs.chapters) {
    args.push("-f", "ffmetadata", "-i", outputs.chapters);
  }

  args.push("-map", `0:${video.index}`);
  for (const track of plan.audio) {
    args.push("-map", `0:${track.index}`);
  }
  for (const index of plan.textSubtitles) {
    args.push("-map", `0:${index}`);
  }
  args.push("-map_metadata", "0", "-map_chapters", outputs.chapters ? "1" : "0", "-c:v", "copy");
  if (video.tagHvc1) {
    args.push("-tag:v", "hvc1");
  }
  if (video.stripDolbyVision) {
    args.push("-bsf:v", "dovi_rpu=strip=1");
  }
  plan.audio.forEach((track, position) => {
    const action = track.action;
    if (track.title) {
      // The handler name is what Jellyfin reads; the padded title becomes
      // what Apple's players read once ffmpeg is done (see track-names.ts).
      args.push(`-metadata:s:a:${position}`, `handler_name=${track.title}`);
      args.push(`-metadata:s:a:${position}`, `title=${track.title}${NAME_PADDING}`);
    }
    if (action.kind === "copy") {
      args.push(`-c:a:${position}`, "copy");
    } else if (action.kind === "alac") {
      args.push(`-c:a:${position}`, "alac");
    } else {
      args.push(
        `-c:a:${position}`,
        "eac3",
        `-b:a:${position}`,
        String(action.bitrate),
        `-ac:a:${position}`,
        String(action.channels),
      );
    }
  });
  if (plan.textSubtitles.length > 0) {
    args.push("-c:s", "mov_text");
  }
  args.push("-max_muxing_queue_size", "4096", "-movflags", "+faststart", "-f", "mp4", outputs.temporary);

  for (const sidecar of outputs.sidecars) {
    args.push("-map", `0:${sidecar.index}`, "-c:s", "copy", "-f", "sup", sidecar.temporary);
  }
  return args;
}

/**
 * Problems with a finished MP4, compared with the plan. Empty means it can
 * replace the source.
 */
export function checkRemux(plan: MediaPlan, result: ProbeResult): string[] {
  const problems: string[] = [];
  const formats = (result.format?.format_name ?? "").split(",");
  if (!formats.includes("mp4") && !formats.includes("mov")) {
    problems.push(`output is ${result.format?.format_name ?? "unreadable"}, not MP4`);
  }
  const streams = result.streams ?? [];
  const count = (type: string) => streams.filter((stream) => stream.codec_type === type).length;
  if (count("video") !== 1) {
    problems.push(`expected 1 video stream, found ${count("video")}`);
  }
  if (count("audio") !== plan.audio.length) {
    problems.push(`expected ${plan.audio.length} audio streams, found ${count("audio")}`);
  }
  if (count("subtitle") !== plan.textSubtitles.length) {
    problems.push(`expected ${plan.textSubtitles.length} subtitle streams, found ${count("subtitle")}`);
  }
  if (plan.video?.tagHvc1) {
    const tag = streams.find((stream) => stream.codec_type === "video")?.codec_tag_string;
    if (tag !== "hvc1") {
      problems.push(`video is tagged ${tag ?? "nothing"}, not hvc1`);
    }
  }
  if (plan.chapters.length > 0 && !hasChapterTrack(result)) {
    problems.push("no chapter track Apple players can read");
  }
  const expected = plan.durationSec;
  const actual = Number(result.format?.duration);
  if (expected !== undefined) {
    if (!Number.isFinite(actual)) {
      problems.push("output has no duration");
    } else if (Math.abs(actual - expected) > Math.max(2, expected * 0.005)) {
      problems.push(`duration ${actual.toFixed(1)}s, source ${expected.toFixed(1)}s`);
    }
  }
  return problems;
}

export interface RemuxDeps {
  runFfmpeg(args: string[]): Promise<void>;
  /** Name the audio tracks for Apple's players, in place. Returns how many it named. */
  nameTracks(file: string): Promise<number>;
  probe(file: string): Promise<ProbeResult>;
  exists(file: string): Promise<boolean>;
  writeFile(file: string, contents: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
}

export type RemuxResult =
  /** `warnings`: the file plays, but something about it is less than it should be. */
  | { ok: true; output: string; sidecars: string[]; warnings: string[] }
  | { ok: false; problems: string[] };

export async function remuxFile(
  source: string,
  plan: MediaPlan,
  deps: RemuxDeps,
): Promise<RemuxResult> {
  const outputs = remuxOutputs(source, plan);
  const finals = [outputs.output, ...outputs.sidecars.map((sidecar) => sidecar.output)];
  const temporaries = [
    outputs.temporary,
    ...outputs.sidecars.map((sidecar) => sidecar.temporary),
    ...(outputs.chapters ? [outputs.chapters] : []),
  ];

  for (const file of finals) {
    if (file !== source && (await deps.exists(file))) {
      return { ok: false, problems: [`${path.basename(file)} already exists`] };
    }
  }

  const cleanUp = async () => {
    for (const file of temporaries) {
      await deps.unlink(file).catch(() => undefined);
    }
  };

  const warnings: string[] = [];
  try {
    if (outputs.chapters) {
      await deps.writeFile(outputs.chapters, chaptersMetadata(plan.chapters));
    }
    await deps.runFfmpeg(remuxArgs(source, plan, outputs));
    const titled = plan.audio.filter((track) => track.title).length;
    if (titled > 0) {
      const named = await deps.nameTracks(outputs.temporary);
      if (named !== titled) {
        warnings.push(`only ${named} of ${titled} audio track names will show in Apple's players`);
      }
    }
  } catch (error) {
    await cleanUp();
    return { ok: false, problems: [`ffmpeg failed: ${errorText(error)}`] };
  }

  let problems: string[];
  try {
    problems = checkRemux(plan, await deps.probe(outputs.temporary));
  } catch (error) {
    problems = [`could not read the output: ${errorText(error)}`];
  }
  if (problems.length > 0) {
    await cleanUp();
    return { ok: false, problems };
  }

  if (outputs.chapters) {
    await deps.unlink(outputs.chapters).catch(() => undefined);
  }
  for (const sidecar of outputs.sidecars) {
    await deps.rename(sidecar.temporary, sidecar.output);
  }
  if (outputs.output === source) {
    // An MP4 being retagged: the rename replaces it in one step.
    await deps.rename(outputs.temporary, outputs.output);
  } else {
    await deps.rename(outputs.temporary, outputs.output);
    await deps.unlink(source);
  }
  return {
    ok: true,
    output: outputs.output,
    sidecars: outputs.sidecars.map((sidecar) => sidecar.output),
    warnings,
  };
}

/**
 * True when a torrent qBittorrent still knows about is reading from this path,
 * so replacing it would break seeding. `contentPaths` are the torrents'
 * `content_path` values: a file for single-file torrents, a folder otherwise.
 */
export function isSeedingFrom(file: string, contentPaths: Iterable<string>): boolean {
  const target = path.normalize(file);
  for (const raw of contentPaths) {
    if (!raw) {
      continue;
    }
    const content = path.normalize(raw).replace(/\/+$/, "");
    if (target === content || target.startsWith(`${content}/`)) {
      return true;
    }
  }
  return false;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
