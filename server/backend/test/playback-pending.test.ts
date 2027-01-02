import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SESSION_COOKIE_NAME } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { writePendingMedia } from "../src/media/pending.js";
import { buildServer } from "./support/build-server.js";

const FILE = "/data/media/tv/Show/Season 1/Show.S01E01.mkv";

/** An episode as it arrives: playable video in a file Apple devices can't open. */
const arrived = {
  Id: "source-1",
  Path: FILE,
  Container: "mkv",
  Bitrate: 2_000_000,
  SupportsDirectPlay: true,
  MediaStreams: [
    { Type: "Video", Index: 0, Codec: "h264", Height: 1080, Width: 1920, BitDepth: 8, Profile: "High" },
    { Type: "Audio", Index: 1, Codec: "aac", Channels: 2, IsDefault: true },
  ],
};
const repackaged = { ...arrived, Path: FILE.replace(".mkv", ".mp4"), Container: "mp4" };

describe("an item the media worker is about to repackage", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function ask(source: Partial<typeof arrived>, query: string, pending: string[] | undefined) {
    const dir = mkdtempSync(path.join(tmpdir(), "churn-playback-pending-"));
    if (pending) {
      const now = Date.now();
      await writePendingMedia(dir, { passStartedAt: now, writtenAt: now, files: pending, left: [] });
    }
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const answer = String(input).includes("/PlaybackInfo?")
        ? { PlaySessionId: "session-1", MediaSources: [source] }
        : {
            Id: "item-1",
            Name: "Example",
            Type: "Movie",
            RunTimeTicks: 7_200_000_000,
            ...(String(input).includes("Path") ? { Path: FILE } : {}),
          };
      return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
    });
    const app = await buildServer(
      loadConfig({
        serverDir: dir,
        readDotEnv: false,
        detectLan: () => undefined,
        env: { CHURN_STATE_DIR: dir, JELLYFIN_API_KEY: "key", JELLYFIN_URL: "http://jellyfin.test:8096" },
      }),
    );
    try {
      const session = app.sessionStore.create({ id: "user-1", name: "tester", isAdmin: false }, "token", {
        kind: "direct",
        deviceId: "device",
      });
      const response = await app.inject({
        method: "GET",
        url: `/api/playback/items/item-1?${query}`,
        headers: { cookie: `${SESSION_COOKIE_NAME}=${session.cookieValue}` },
      });
      expect(response.statusCode).toBe(200);
      return response.json().item as { playbackMethod: string; gettingReady?: true };
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("says so to an Apple device, and can still be watched", async () => {
    const item = await ask(arrived, "client=tvos&quality=medium", [FILE]);
    expect(item).toMatchObject({ playbackMethod: "hls", gettingReady: true });
  });

  it("finds the file when Jellyfin keeps its path from this person", async () => {
    const { Path: _, ...hidden } = arrived;
    expect(await ask(hidden, "client=tvos", [FILE])).toHaveProperty("gettingReady", true);
  });

  it("says nothing once it can be sent whole, or when no worker runs", async () => {
    expect(await ask(repackaged, "client=tvos", [repackaged.Path])).not.toHaveProperty("gettingReady");
    expect(await ask(arrived, "client=tvos", undefined)).not.toHaveProperty("gettingReady");
  });

  it("doesn't hold up a copy that is converted anyway, or the web page", async () => {
    const large = { ...arrived, Bitrate: 20_000_000 };
    expect(await ask(large, "client=tvos&quality=medium", [FILE])).not.toHaveProperty("gettingReady");
    expect(await ask(arrived, "quality=max", [FILE])).not.toHaveProperty("gettingReady");
  });
});
