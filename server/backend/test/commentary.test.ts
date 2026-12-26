import { describe, expect, it } from "vitest";

import { commentaryTracks, isCommentary } from "../src/commentary.js";
import { mapPlaybackItem } from "../src/playback.js";

const audio = (Index: number, Title?: string) => ({ Type: "Audio", Index, ...(Title ? { Title } : {}) });

describe("commentary tracks", () => {
  it("goes by the track's own name, in several languages", () => {
    for (const name of [
      "Commentary 1",
      "Director's commentary",
      "Audio Commentaries",
      "Commentaire audio",
      "Comentarios del director",
      "Audiokommentar",
      "Kommentar des Regisseurs",
    ]) {
      expect([name, isCommentary(audio(1, name))]).toEqual([name, true]);
    }
    for (const name of [undefined, "Surround 5.1", "Stereo", "Descriptive Audio", "English"]) {
      expect([name, isCommentary(audio(1, name))]).toEqual([name, false]);
    }
    expect(isCommentary({ Type: "Subtitle", Index: 4, Title: "Commentary" })).toBe(false);
  });

  it("lists each one with the index the player asks for", () => {
    expect(commentaryTracks([audio(1, "Surround"), audio(2, "Commentary 1"), audio(3, " Commentary 2 ")])).toEqual([
      { index: 2, name: "Commentary 1" },
      { index: 3, name: "Commentary 2" },
    ]);
    expect(commentaryTracks(undefined)).toEqual([]);
  });

  it("marks them among a title's audio tracks", () => {
    const item = mapPlaybackItem(
      { Id: "m1", Name: "A film", Type: "Movie" },
      { Id: "s1", MediaStreams: [audio(1), audio(2, "Commentary 1")] },
      undefined,
      "/x",
    );
    expect(item?.audioTracks.map((track) => track.commentary)).toEqual([undefined, true]);
  });
});
