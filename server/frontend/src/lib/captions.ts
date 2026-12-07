import type { PlaybackSubtitle } from "@/api/types";

// Closed captions: which track to show when captions go on, and remembering
// on/off and the language per browser, so the next video starts the same way.

const CAPTIONS_KEY = "churn:play:captions";

export interface CaptionPreference {
  on: boolean;
  /** The language of the last track chosen, as the track gave it. */
  language?: string;
}

// Jellyfin reports ISO 639-2 codes ("eng"); browsers report BCP 47 ("en-US").
// Both forms of the common languages, with the bibliographic variants.
const ISO_639_2: Record<string, string> = {
  ara: "ar", chi: "zh", zho: "zh", cze: "cs", ces: "cs", dan: "da", dut: "nl", nld: "nl",
  eng: "en", fin: "fi", fre: "fr", fra: "fr", ger: "de", deu: "de", gre: "el", ell: "el",
  heb: "he", hin: "hi", hun: "hu", ind: "id", ita: "it", jpn: "ja", kor: "ko", nob: "nb",
  nor: "no", pol: "pl", por: "pt", rum: "ro", ron: "ro", rus: "ru", spa: "es", swe: "sv",
  tha: "th", tur: "tr", ukr: "uk", vie: "vi",
};

/** "en-US", "eng" and "English" all become "en"; unknown codes pass through. */
export function normalizeLanguage(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const lower = code.trim().toLowerCase();
  if (!lower || lower === "und") return undefined;
  const base = lower.split(/[-_]/)[0] ?? lower;
  if (base.length === 3) return ISO_639_2[base] ?? base;
  if (base.length === 2) return base;
  if (lower === "english") return "en";
  return base;
}

/**
 * The track to show when captions go on: the remembered language, then the
 * viewer's languages in order, then English, then the first track.
 */
export function chooseCaptionTrack(
  tracks: readonly PlaybackSubtitle[],
  preferred: readonly (string | undefined)[],
): PlaybackSubtitle | undefined {
  if (tracks.length === 0) return undefined;
  for (const wanted of [...preferred, "en"]) {
    const language = normalizeLanguage(wanted);
    if (!language) continue;
    const match = tracks.find((track) => normalizeLanguage(track.language) === language);
    if (match) return match;
  }
  return tracks[0];
}

/** The languages to try, best first: the remembered one, then the browser's. */
export function preferredCaptionLanguages(
  preference: CaptionPreference,
  browserLanguages: readonly string[] = viewerLanguages(),
): string[] {
  return [preference.language, ...browserLanguages].filter(
    (language): language is string => Boolean(language),
  );
}

/** The track a new video should start with: none unless captions were on. */
export function initialCaptionTrack(
  tracks: readonly PlaybackSubtitle[],
  preference: CaptionPreference,
  browserLanguages?: readonly string[],
): number | null {
  if (!preference.on) return null;
  return chooseCaptionTrack(tracks, preferredCaptionLanguages(preference, browserLanguages))?.index ?? null;
}

export function readCaptionPreference(store: Pick<Storage, "getItem"> | undefined = storage()): CaptionPreference {
  try {
    const raw = store?.getItem(CAPTIONS_KEY);
    if (!raw) return { on: false };
    const value = JSON.parse(raw) as unknown;
    if (typeof value !== "object" || value === null) return { on: false };
    const { on, language } = value as Record<string, unknown>;
    return {
      on: on === true,
      ...(typeof language === "string" && language ? { language } : {}),
    };
  } catch {
    return { on: false };
  }
}

export function writeCaptionPreference(
  preference: CaptionPreference,
  store: Pick<Storage, "setItem"> | undefined = storage(),
): void {
  try {
    store?.setItem(CAPTIONS_KEY, JSON.stringify(preference));
  } catch {
    // Preferences are optional; captions still work without storage.
  }
}

/** The preference after the viewer picks a track, or turns captions off (null). */
export function preferenceAfterChoice(
  previous: CaptionPreference,
  track: PlaybackSubtitle | undefined,
): CaptionPreference {
  if (!track) return { ...previous, on: false };
  return { on: true, language: track.language ?? previous.language };
}

function viewerLanguages(): string[] {
  if (typeof navigator === "undefined") return [];
  return navigator.languages?.length ? [...navigator.languages] : navigator.language ? [navigator.language] : [];
}

function storage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}
