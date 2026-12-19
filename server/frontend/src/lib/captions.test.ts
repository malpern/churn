import { describe, expect, it } from "vitest";

import type { PlaybackSubtitle } from "@/api/types";

import {
  chooseCaptionTrack,
  initialCaptionTrack,
  normalizeLanguage,
  preferenceAfterChoice,
  readCaptionPreference,
  writeCaptionPreference,
} from "./captions";

const track = (index: number, language?: string): PlaybackSubtitle => ({
  index,
  label: language ?? "Unknown",
  forced: false,
  burnIn: false,
  url: `/api/playback/items/x/subtitles/${index}`,
  ...(language ? { language } : {}),
});

const spanish = track(3, "spa");
const english = track(4, "eng");
const french = track(5, "fre");
const unknown = track(6);

function memory(initial?: string) {
  const values = new Map<string, string>(initial ? [["churn:play:captions", initial]] : []);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

describe("normalizeLanguage", () => {
  it("matches Jellyfin's three-letter codes with browser tags", () => {
    expect(normalizeLanguage("eng")).toBe("en");
    expect(normalizeLanguage("en-US")).toBe("en");
    expect(normalizeLanguage("ger")).toBe("de");
    expect(normalizeLanguage("deu")).toBe("de");
    expect(normalizeLanguage("pt_BR")).toBe("pt");
  });

  it("treats undetermined or missing as no language", () => {
    expect(normalizeLanguage("und")).toBeUndefined();
    expect(normalizeLanguage("")).toBeUndefined();
    expect(normalizeLanguage(undefined)).toBeUndefined();
  });
});

describe("chooseCaptionTrack", () => {
  it("picks the viewer's language first", () => {
    expect(chooseCaptionTrack([english, spanish, french], ["es-MX", "en"])).toBe(spanish);
  });

  it("falls back to English when the viewer's language has no track", () => {
    expect(chooseCaptionTrack([spanish, english], ["ja-JP"])).toBe(english);
  });

  it("falls back to the first track when there is no English either", () => {
    expect(chooseCaptionTrack([french, spanish], ["ja"])).toBe(french);
    expect(chooseCaptionTrack([unknown], [])).toBe(unknown);
  });

  it("has nothing to choose without tracks", () => {
    expect(chooseCaptionTrack([], ["en"])).toBeUndefined();
  });
});

describe("initialCaptionTrack", () => {
  it("starts without captions unless they were left on", () => {
    expect(initialCaptionTrack([english], { on: false }, ["en"])).toBeNull();
  });

  it("prefers the remembered language over the browser's", () => {
    expect(initialCaptionTrack([english, french], { on: true, language: "fre" }, ["en-GB"])).toBe(5);
  });

  it("uses the browser's language when the remembered one is missing", () => {
    expect(initialCaptionTrack([english, spanish], { on: true, language: "ita" }, ["es"])).toBe(3);
  });

  it("stays off when the video has no text tracks", () => {
    expect(initialCaptionTrack([], { on: true, language: "eng" }, ["en"])).toBeNull();
  });
});

describe("remembering the choice", () => {
  it("round-trips on/off and the language", () => {
    const store = memory();
    writeCaptionPreference({ on: true, language: "spa" }, store);
    expect(readCaptionPreference(store)).toEqual({ on: true, language: "spa" });
  });

  it("reads nothing, or junk, as off", () => {
    expect(readCaptionPreference(memory())).toEqual({ on: false });
    expect(readCaptionPreference(memory("not json"))).toEqual({ on: false });
    expect(readCaptionPreference(memory('{"on":"yes","language":7}'))).toEqual({ on: false });
    expect(readCaptionPreference(undefined)).toEqual({ on: false });
  });

  it("keeps the language when captions are turned off, and takes the new one when picked", () => {
    const on = { on: true, language: "eng" };
    expect(preferenceAfterChoice(on, undefined)).toEqual({ on: false, language: "eng" });
    expect(preferenceAfterChoice(on, spanish)).toEqual({ on: true, language: "spa" });
    expect(preferenceAfterChoice(on, unknown)).toEqual({ on: true, language: "eng" });
  });
});
