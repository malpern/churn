import { STOCK_HANDLER } from "./media/plan.js";
import type { JellyfinMediaStream } from "./upstream/jellyfin.js";

/** "Commentary with…", and the same word as other languages' discs name it. */
const COMMENTARY = /\b(commentar(y|ies)|commentaires?|comentarios?|coment[aá]rios?|commento|\w*kommentar\w*)\b/iu;

/**
 * An audio track that is people talking about the film. Only what the file
 * says: an unnamed extra track may as well be a stereo mix.
 */
export function isCommentary(stream: JellyfinMediaStream): boolean {
  return stream.Type === "Audio" && COMMENTARY.test(stream.Title ?? "");
}

export interface CommentaryTrack {
  index: number;
  name: string;
}

export function commentaryTracks(streams: JellyfinMediaStream[] | undefined): CommentaryTrack[] {
  return (streams ?? []).flatMap((stream) =>
    isCommentary(stream) && stream.Index !== undefined && stream.Title
      ? [{ index: stream.Index, name: stream.Title.trim() }]
      : [],
  );
}

/** Says how a track is stored, not what is on it: "English 5.1", "AC3 448 kbps", "Track 2". */
const TECHNICAL =
  /\b(audio|track|sound|stereo|mono|surround|dual|ch|channels?|a?ac-?3|aac|e-?ac-?3|ddp?|dolby|digital|plus|dts|flac|pcm|opus|mp3|truehd|k(bps|b\/s)|k?hz|bits?)\b|[\d.,@:()[\]/#_-]+/giu;

const languages = new Intl.DisplayNames(["en"], { type: "language" });

function languageName(code: string | undefined): string | undefined {
  if (!code || /^(und|unk|mis|zxx)$/i.test(code)) return undefined;
  try {
    const name = languages.of(code);
    return name && name.toLowerCase() !== code.toLowerCase() ? name : undefined;
  } catch {
    return undefined;
  }
}

function isNamed(stream: JellyfinMediaStream): boolean {
  const title = stream.Title?.trim() ?? "";
  if (!title || STOCK_HANDLER.test(title)) return false;
  const rest = title.replace(TECHNICAL, " ").trim().toLowerCase();
  return rest !== "" && rest !== languageName(stream.Language)?.toLowerCase() && rest !== stream.Language?.toLowerCase();
}

function layout(channels: number | undefined): string | undefined {
  if (channels === undefined || channels < 1) return undefined;
  return channels === 1 ? "mono" : channels === 2 ? "stereo" : channels === 6 ? "5.1" : channels === 8 ? "7.1" : `${channels} channels`;
}

/**
 * Extra tracks the file says nothing about. One may be a commentary, a
 * description for blind viewers or only another mix, so each is offered by
 * what is known: "Track 2: English, stereo". A track in another language is a
 * dub, which the player's own menu names.
 */
export function unnamedTracks(streams: JellyfinMediaStream[] | undefined): CommentaryTrack[] {
  const audio = (streams ?? []).filter((stream) => stream.Type === "Audio" && stream.Index !== undefined);
  // The one that plays unless another is chosen, as `resolveTracks` picks it.
  const main = audio.find((stream) => stream.IsDefault) ?? audio[0];
  const mainLanguage = languageName(main?.Language);
  return audio.flatMap((stream, position) => {
    if (stream === main || isCommentary(stream) || isNamed(stream)) return [];
    const language = languageName(stream.Language);
    if (language && mainLanguage && language !== mainLanguage) return [];
    const known = [language, layout(stream.Channels)].filter(Boolean).join(", ");
    return [{ index: stream.Index!, name: `Track ${position + 1}${known ? `: ${known}` : ""}` }];
  });
}
