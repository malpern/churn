/**
 * Decide what a library file needs so Apple TV, iPhone and iPad can play it
 * directly: nothing, a repackage into MP4 (video untouched), or a different
 * release ("swap") because the video itself can't play without conversion.
 *
 * Input is `ffprobe -show_format -show_streams -of json` output. Pure: no I/O.
 */

export interface ProbeStream {
  index: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  pix_fmt?: string;
  field_order?: string;
  channels?: number;
  disposition?: Record<string, number | undefined>;
  tags?: Record<string, string | undefined>;
  side_data_list?: Array<Record<string, unknown>>;
}

export interface ProbeChapter {
  time_base?: string;
  start?: number;
  end?: number;
  tags?: Record<string, string | undefined>;
}

export interface ProbeResult {
  format?: { format_name?: string; duration?: string };
  streams?: ProbeStream[];
  /** Present when ffprobe ran with `-show_chapters`. */
  chapters?: ProbeChapter[];
}

/** A chapter as the MP4 will get it: every one titled. */
export interface PlanChapter {
  /** ffmetadata time base, e.g. `1/1000000000`. */
  timeBase: string;
  start: number;
  end: number;
  title: string;
}

export type MediaVerdict =
  /** Plays directly as it is. */
  | "direct"
  /** Repackage into MP4; video is copied, audio maybe converted. */
  | "remux"
  /** The video can't play directly; find a different release. */
  | "swap"
  /** Repackaging would lose something that matters; leave it for a person. */
  | "hold"
  /** Not a video file we handle (no video stream, unreadable). */
  | "skip";

export type AudioAction =
  | { kind: "copy" }
  | { kind: "eac3"; channels: number; bitrate: number }
  | { kind: "alac" };

export interface MediaPlan {
  verdict: MediaVerdict;
  /** Why, in plain words; empty for `direct`. */
  reasons: string[];
  /** Set for `remux`. */
  video?: { index: number; tagHvc1: boolean; stripDolbyVision: boolean };
  /** `title` names one of several tracks, so people can tell them apart. */
  audio: Array<{ index: number; action: AudioAction; title?: string }>;
  /** Text subtitles, converted to MP4 text tracks. */
  textSubtitles: number[];
  /** PGS subtitles, written beside the MP4 as `.sup` files. */
  imageSubtitles: Array<{ index: number; language?: string; forced: boolean }>;
  /**
   * Chapters to write. Every one has a title: ffmpeg writes no Apple-readable
   * chapter track for untitled chapters (only a reference to a missing one).
   */
  chapters: PlanChapter[];
  /** Source duration in seconds, when known; used to check the result. */
  durationSec?: number;
}

export interface PlanOptions {
  /** The installed ffmpeg has the `dovi_rpu` bitstream filter (ffmpeg 7+). */
  canStripDolbyVision?: boolean;
}

const MP4_EXTENSIONS = new Set(["mp4", "m4v", "mov"]);
const COPY_AUDIO = new Set(["aac", "ac3", "eac3", "alac", "mp3"]);
const TEXT_SUBTITLES = new Set(["subrip", "srt", "ass", "ssa", "webvtt", "mov_text", "text"]);
const H264_PIX = new Set(["yuv420p", "yuvj420p", "nv12"]);
const HEVC_PIX = new Set(["yuv420p", "yuvj420p", "nv12", "yuv420p10le", "p010le"]);
const PROGRESSIVE = new Set(["progressive", "unknown"]);
const SURROUND_BITRATE = 640_000;
const STEREO_BITRATE = 224_000;
/** What programs call a track that wasn't given a name: "SoundHandler", "Core Media Audio"… */
export const STOCK_HANDLER = /handler|core media|iso media|gpac|l-smash|mainconcept|^(sound|audio|stereo|mono|surround)$/i;

export function planMedia(
  probe: ProbeResult,
  fileName: string,
  options: PlanOptions = {},
): MediaPlan {
  const streams = probe.streams ?? [];
  const durationSec = parseDuration(probe.format?.duration);
  const chapters = planChapters(probe.chapters);
  const base = {
    audio: [],
    textSubtitles: [],
    imageSubtitles: [],
    chapters: [],
    ...(durationSec !== undefined ? { durationSec } : {}),
  };

  const videos = streams.filter(
    (stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1,
  );
  const video = videos[0];
  if (!video) {
    return { ...base, verdict: "skip", reasons: ["no video stream"] };
  }

  const swap = videoSwapReasons(video, options);
  if (swap.length > 0) {
    return { ...base, verdict: "swap", reasons: swap };
  }

  const reasons: string[] = [];
  const isMp4 = isMp4Container(probe, fileName);
  if (!isMp4) {
    reasons.push(`${containerLabel(probe, fileName)} container`);
  }

  const hevc = video.codec_name === "hevc";
  const tagHvc1 = hevc && video.codec_tag_string !== "hvc1";
  if (isMp4 && tagHvc1) {
    reasons.push("HEVC is not tagged hvc1");
  }
  if (isMp4 && chapters.length > 0 && !hasChapterTrack(probe)) {
    reasons.push("chapters Apple players can't read");
  }
  const stripDolbyVision = dolbyVisionProfile(video) === 7;
  if (stripDolbyVision) {
    reasons.push("Dolby Vision profile 7 (kept as HDR10)");
  }

  const audio = streams
    .filter((stream) => stream.codec_type === "audio")
    .map((stream, _position, all) => {
      const title = all.length > 1 ? trackTitle(stream) : undefined;
      return { index: stream.index, action: audioAction(stream), ...(title ? { title } : {}) };
    });
  if (isMp4 && audio.length > 1 && streams.some(hasUnreadName)) {
    reasons.push("audio track names players can't read");
  }
  for (const [position, track] of audio.entries()) {
    if (track.action.kind !== "copy") {
      const codec = streams.find((stream) => stream.index === track.index)?.codec_name;
      reasons.push(`audio track ${position + 1} is ${codec ?? "unknown"}`);
    }
  }

  const subtitles = streams.filter((stream) => stream.codec_type === "subtitle");
  const textSubtitles: number[] = [];
  const imageSubtitles: MediaPlan["imageSubtitles"] = [];
  const unsupported: string[] = [];
  for (const stream of subtitles) {
    const codec = stream.codec_name ?? "";
    if (TEXT_SUBTITLES.has(codec)) {
      textSubtitles.push(stream.index);
    } else if (codec === "hdmv_pgs_subtitle") {
      imageSubtitles.push({
        index: stream.index,
        ...(language(stream) ? { language: language(stream) } : {}),
        forced: stream.disposition?.forced === 1,
      });
    } else {
      unsupported.push(codec || "unknown");
    }
  }

  if (reasons.length === 0) {
    return { ...base, verdict: "direct", reasons: [] };
  }
  if (unsupported.length > 0) {
    // DVD and DVB bitmaps can't go into MP4 or a sidecar ffmpeg writes, so
    // repackaging would silently drop them.
    return {
      ...base,
      verdict: "hold",
      reasons: [...reasons, `${[...new Set(unsupported)].join(", ")} subtitles can't be carried over`],
    };
  }
  return {
    ...base,
    verdict: "remux",
    reasons,
    video: { index: video.index, tagHvc1, stripDolbyVision },
    audio,
    textSubtitles,
    imageSubtitles,
    chapters,
  };
}

/**
 * Chapters with a usable time base and times, in order, each titled; blank
 * ones become "Chapter N".
 */
export function planChapters(chapters: ProbeChapter[] | undefined): PlanChapter[] {
  return (chapters ?? [])
    .filter(
      (chapter) =>
        typeof chapter.time_base === "string" &&
        /^\d+\/\d+$/.test(chapter.time_base) &&
        Number.isSafeInteger(chapter.start) &&
        Number.isSafeInteger(chapter.end) &&
        (chapter.start as number) >= 0 &&
        (chapter.end as number) >= (chapter.start as number),
    )
    .map((chapter, position) => ({
      timeBase: chapter.time_base as string,
      start: chapter.start as number,
      end: chapter.end as number,
      title: chapter.tags?.title?.trim() || `Chapter ${position + 1}`,
    }));
}

/** The QuickTime chapter track Apple players read: a `text` data track. */
export function hasChapterTrack(probe: ProbeResult): boolean {
  return (probe.streams ?? []).some(
    (stream) => stream.codec_type === "data" && stream.codec_tag_string === "text",
  );
}

function videoSwapReasons(video: ProbeStream, options: PlanOptions): string[] {
  const codec = video.codec_name ?? "unknown";
  const pix = video.pix_fmt ?? "";
  const reasons: string[] = [];
  if (codec === "h264") {
    if (pix && !H264_PIX.has(pix)) {
      reasons.push(`H.264 ${pix} (only 8-bit 4:2:0 plays directly)`);
    }
  } else if (codec === "hevc") {
    if (pix && !HEVC_PIX.has(pix)) {
      reasons.push(`HEVC ${pix} (only 8/10-bit 4:2:0 plays directly)`);
    }
  } else {
    reasons.push(`${codec} video`);
  }
  if (video.field_order && !PROGRESSIVE.has(video.field_order)) {
    reasons.push("interlaced video");
  }
  const dv = dolbyVisionProfile(video);
  if (dv !== undefined && dv !== 5 && dv !== 8 && dv !== 7) {
    reasons.push(`Dolby Vision profile ${dv}`);
  }
  if (dv === 7 && !options.canStripDolbyVision) {
    reasons.push("Dolby Vision profile 7, and this ffmpeg can't convert it");
  }
  return reasons;
}

function trackTitle(stream: ProbeStream): string | undefined {
  const { title, name, handler_name: handler } = stream.tags ?? {};
  const own = title?.trim() || name?.trim();
  if (own) {
    return own;
  }
  if (handler?.trim() && !STOCK_HANDLER.test(handler.trim())) {
    return handler.trim();
  }
  return stream.disposition?.comment === 1 ? "Commentary" : undefined;
}

/** Named only by ffmpeg's `name` atom, which players ignore (see track-names.ts). */
function hasUnreadName(stream: ProbeStream): boolean {
  const name = stream.tags?.name?.trim();
  return stream.codec_type === "audio" && Boolean(name) && stream.tags?.handler_name?.trim() !== name;
}

function audioAction(stream: ProbeStream): AudioAction {
  const codec = stream.codec_name ?? "";
  if (COPY_AUDIO.has(codec)) {
    return { kind: "copy" };
  }
  if (codec === "flac") {
    // FLAC plays on Apple TV, but ffmpeg still marks FLAC-in-MP4 experimental.
    // ALAC is lossless too and is native to MP4.
    return { kind: "alac" };
  }
  const channels = Math.min(Math.max(stream.channels ?? 2, 1), 6);
  return {
    kind: "eac3",
    channels,
    bitrate: channels > 2 ? SURROUND_BITRATE : STEREO_BITRATE,
  };
}

export function dolbyVisionProfile(video: ProbeStream): number | undefined {
  for (const entry of video.side_data_list ?? []) {
    const type = String(entry.side_data_type ?? "").toLowerCase();
    if (type.includes("dovi") || type.includes("dolby vision")) {
      const profile = Number(entry.dv_profile);
      return Number.isFinite(profile) ? profile : undefined;
    }
  }
  return undefined;
}

function isMp4Container(probe: ProbeResult, fileName: string): boolean {
  const formats = (probe.format?.format_name ?? "").split(",");
  return MP4_EXTENSIONS.has(extension(fileName)) && formats.some((name) => name === "mp4" || name === "mov");
}

function containerLabel(probe: ProbeResult, fileName: string): string {
  const formats = probe.format?.format_name ?? "";
  if (formats.includes("matroska")) {
    return "MKV";
  }
  return (extension(fileName) || formats.split(",")[0] || "unknown").toUpperCase();
}

function extension(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : "";
}

function language(stream: ProbeStream): string | undefined {
  const value = stream.tags?.language?.trim().toLowerCase();
  return value && value !== "und" ? value : undefined;
}

function parseDuration(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
