import { describe, expect, it } from "vitest";

import { planMedia, type ProbeResult, type ProbeStream } from "../../src/media/plan.js";

const MKV = "matroska,webm";
const MP4 = "mov,mp4,m4a,3gp,3g2,mj2";

function video(overrides: Partial<ProbeStream> = {}): ProbeStream {
  return {
    index: 0,
    codec_type: "video",
    codec_name: "h264",
    pix_fmt: "yuv420p",
    field_order: "progressive",
    ...overrides,
  };
}

function audio(index: number, codec: string, channels = 6): ProbeStream {
  return { index, codec_type: "audio", codec_name: codec, channels };
}

function subtitle(index: number, codec: string, overrides: Partial<ProbeStream> = {}): ProbeStream {
  return { index, codec_type: "subtitle", codec_name: codec, ...overrides };
}

function probe(format: string, streams: ProbeStream[], duration = "1320.5"): ProbeResult {
  return { format: { format_name: format, duration }, streams };
}

describe("media plan", () => {
  it("leaves an H.264/AAC MP4 alone", () => {
    const plan = planMedia(probe(MP4, [video(), audio(1, "aac", 2)]), "Movie.mp4");
    expect(plan).toMatchObject({ verdict: "direct", reasons: [] });
  });

  it("repackages an H.264 MKV with E-AC3 audio, copying both", () => {
    const plan = planMedia(probe(MKV, [video(), audio(1, "eac3")]), "Show.S01E01.mkv");
    expect(plan).toMatchObject({
      verdict: "remux",
      reasons: ["MKV container"],
      video: { index: 0, tagHvc1: false, stripDolbyVision: false },
      audio: [{ index: 1, action: { kind: "copy" } }],
      durationSec: 1320.5,
    });
  });

  it("tags HEVC as hvc1, including in an MP4 that uses hev1", () => {
    const mkv = planMedia(
      probe(MKV, [video({ codec_name: "hevc", pix_fmt: "yuv420p10le", codec_tag_string: "[0][0][0][0]" })]),
      "Movie.mkv",
    );
    expect(mkv.video?.tagHvc1).toBe(true);

    const mp4 = planMedia(
      probe(MP4, [video({ codec_name: "hevc", codec_tag_string: "hev1" }), audio(1, "aac")]),
      "Movie.mp4",
    );
    expect(mp4).toMatchObject({ verdict: "remux", reasons: ["HEVC is not tagged hvc1"] });

    const ready = planMedia(
      probe(MP4, [video({ codec_name: "hevc", codec_tag_string: "hvc1" }), audio(1, "aac")]),
      "Movie.mp4",
    );
    expect(ready.verdict).toBe("direct");
  });

  it("converts DTS and TrueHD to E-AC3, FLAC to ALAC, and caps channels at 5.1", () => {
    const plan = planMedia(
      probe(MKV, [video(), audio(1, "dts", 6), audio(2, "truehd", 8), audio(3, "flac", 2), audio(4, "opus", 2)]),
      "Movie.mkv",
    );
    expect(plan.verdict).toBe("remux");
    expect(plan.audio).toEqual([
      { index: 1, action: { kind: "eac3", channels: 6, bitrate: 640_000 } },
      { index: 2, action: { kind: "eac3", channels: 6, bitrate: 640_000 } },
      { index: 3, action: { kind: "alac" } },
      { index: 4, action: { kind: "eac3", channels: 2, bitrate: 224_000 } },
    ]);
    expect(plan.reasons).toContain("audio track 1 is dts");
  });

  it.each([
    ["AV1", video({ codec_name: "av1" }), "av1 video"],
    ["MPEG-4 Part 2 (Xvid)", video({ codec_name: "mpeg4" }), "mpeg4 video"],
    ["VC-1", video({ codec_name: "vc1" }), "vc1 video"],
    ["10-bit H.264", video({ pix_fmt: "yuv420p10le" }), "H.264 yuv420p10le"],
    ["4:2:2 HEVC", video({ codec_name: "hevc", pix_fmt: "yuv422p10le" }), "HEVC yuv422p10le"],
    ["interlaced", video({ field_order: "tt" }), "interlaced video"],
  ])("asks for a different release for %s video", (_label, stream, reason) => {
    const plan = planMedia(probe(MKV, [stream, audio(1, "aac")]), "Movie.mkv");
    expect(plan.verdict).toBe("swap");
    expect(plan.reasons.join("; ")).toContain(reason);
  });

  it("keeps Dolby Vision 5 and 8, and converts 7 only when ffmpeg can", () => {
    const dv = (profile: number) =>
      video({
        codec_name: "hevc",
        pix_fmt: "yuv420p10le",
        side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: profile }],
      });
    expect(planMedia(probe(MKV, [dv(8)]), "a.mkv").video?.stripDolbyVision).toBe(false);
    expect(planMedia(probe(MP4, [dv(5)]), "a.mp4").verdict).toBe("remux");
    expect(planMedia(probe(MKV, [dv(7)]), "a.mkv").verdict).toBe("swap");
    const seven = planMedia(probe(MKV, [dv(7)]), "a.mkv", { canStripDolbyVision: true });
    expect(seven).toMatchObject({ verdict: "remux", video: { stripDolbyVision: true } });
  });

  it("sends text subtitles into the MP4 and PGS subtitles to sidecar files", () => {
    const plan = planMedia(
      probe(MKV, [
        video(),
        audio(1, "aac"),
        subtitle(2, "subrip", { tags: { language: "eng" } }),
        subtitle(3, "ass"),
        subtitle(4, "hdmv_pgs_subtitle", { tags: { language: "eng" }, disposition: { forced: 1 } }),
        subtitle(5, "hdmv_pgs_subtitle", { tags: { language: "und" } }),
      ]),
      "Movie.mkv",
    );
    expect(plan.textSubtitles).toEqual([2, 3]);
    expect(plan.imageSubtitles).toEqual([
      { index: 4, language: "eng", forced: true },
      { index: 5, forced: false },
    ]);
  });

  it("holds a file whose DVD subtitles would be lost", () => {
    const plan = planMedia(
      probe(MKV, [video(), audio(1, "ac3"), subtitle(2, "dvd_subtitle")]),
      "Movie.mkv",
    );
    expect(plan.verdict).toBe("hold");
    expect(plan.reasons.at(-1)).toBe("dvd_subtitle subtitles can't be carried over");
  });

  it("ignores cover art and skips files with no video", () => {
    const cover = video({ index: 3, codec_name: "mjpeg", disposition: { attached_pic: 1 } });
    expect(planMedia(probe(MKV, [video(), audio(1, "aac"), cover]), "a.mkv").verdict).toBe("remux");
    expect(planMedia(probe(MKV, [audio(0, "flac"), cover]), "a.mka")).toMatchObject({
      verdict: "skip",
    });
    expect(planMedia({}, "broken.mkv").verdict).toBe("skip");
  });
});

describe("media plan chapters", () => {
  const chapters = [
    { time_base: "1/1000", start: 0, end: 60_000, tags: { title: " Opening " } },
    { time_base: "1/1000", start: 60_000, end: 120_000 },
    { time_base: "nonsense", start: 1, end: 2 },
    { time_base: "1/1000", start: 5, end: 1 },
  ];
  const chapterTrack: ProbeStream = { index: 2, codec_type: "data", codec_name: "bin_data", codec_tag_string: "text" };

  it("carries usable chapters into a repackage, titling blank ones", () => {
    const plan = planMedia({ ...probe(MKV, [video(), audio(1, "aac")]), chapters }, "Movie.mkv");
    expect(plan.chapters).toEqual([
      { timeBase: "1/1000", start: 0, end: 60_000, title: "Opening" },
      { timeBase: "1/1000", start: 60_000, end: 120_000, title: "Chapter 2" },
    ]);
  });

  it("repackages an MP4 whose chapters Apple players can't read", () => {
    const plan = planMedia({ ...probe(MP4, [video(), audio(1, "aac")]), chapters }, "Movie.mp4");
    expect(plan).toMatchObject({ verdict: "remux", reasons: ["chapters Apple players can't read"] });
  });

  it("leaves an MP4 alone when its chapter track is there, or it has no chapters", () => {
    expect(planMedia({ ...probe(MP4, [video(), audio(1, "aac"), chapterTrack]), chapters }, "Movie.mp4").verdict).toBe(
      "direct",
    );
    expect(planMedia(probe(MP4, [video(), audio(1, "aac")]), "Movie.mp4").verdict).toBe("direct");
  });

  it("names one of several audio tracks only by a name somebody gave it", () => {
    const named = (tags: Record<string, string>, comment = 0) =>
      planMedia(
        {
          format: { format_name: "matroska,webm", duration: "100" },
          streams: [
            { index: 0, codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p" },
            { index: 1, codec_type: "audio", codec_name: "aac", channels: 2 },
            { index: 2, codec_type: "audio", codec_name: "aac", channels: 2, tags, disposition: { comment } },
          ],
        },
        "Film.mkv",
      ).audio[1]?.title;
    expect(named({ title: "Commentary 1", handler_name: "SoundHandler" })).toBe("Commentary 1");
    expect(named({ handler_name: "Commentary 2" })).toBe("Commentary 2");
    for (const stock of ["SoundHandler", "Core Media Audio", "Sound Media Handler", "Stereo"]) {
      expect(named({ handler_name: stock })).toBeUndefined();
    }
    expect(named({ handler_name: "SoundHandler" }, 1)).toBe("Commentary");
  });
});
