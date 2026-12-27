import { describe, expect, it } from "vitest";

import { commentaryTracks, isCommentary, unnamedTracks } from "../src/commentary.js";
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

  it("offers extra tracks the file doesn't name by what is known of them", () => {
    const main = { ...audio(1, "Surround 5.1"), Language: "eng", Channels: 6, IsDefault: true };
    const extra = (Index: number, Title: string | undefined, Language: string | undefined, Channels?: number) => ({
      ...audio(Index, Title), ...(Language ? { Language } : {}), ...(Channels ? { Channels } : {}),
    });
    expect(unnamedTracks([
      main,
      extra(2, undefined, "eng", 2),
      extra(3, "SoundHandler", "und", 1),
      extra(4, "English AC3 5.1 @ 448 kbps", "eng", 6),
      extra(5, "Commentary 1", "eng", 2),
      extra(6, "Descriptive Audio", "eng", 2),
      extra(7, undefined, "fre", 6),
      extra(8, undefined, undefined),
    ])).toEqual([
      { index: 2, name: "Track 2: English, stereo" },
      { index: 3, name: "Track 3: mono" },
      { index: 4, name: "Track 4: English, 5.1" },
      { index: 8, name: "Track 8" },
    ]);
    // The film's own sound is never "extra", wherever it is in the file.
    expect(unnamedTracks([audio(1), { ...audio(2), IsDefault: true }])).toEqual([{ index: 1, name: "Track 1" }]);
    expect(unnamedTracks([audio(1)])).toEqual([]);
    expect(unnamedTracks(undefined)).toEqual([]);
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
