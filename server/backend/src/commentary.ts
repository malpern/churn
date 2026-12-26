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
