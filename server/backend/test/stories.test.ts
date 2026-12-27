import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { guideTopic } from "../src/guide-topics.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { StoryFile } from "../src/schemas/stories.js";
import { buildServer } from "../src/server.js";
import { isAllowedArtworkUrl } from "../src/search.js";
import { isStoryId } from "../src/stories.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
beforeEach(() => clearMetadataCache());
afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

const image = (name: string) => `https://image.tmdb.org/t/p/original/${name}.jpg`;
const proxied = (name: string) => `/api/search/images/radarr?url=${encodeURIComponent(`https://image.tmdb.org/t/p/w1280/${name}.jpg`)}`;

const STORY = {
  title: "Films About Lamps",
  kicker: "Made up",
  byline: "By Alex Example",
  source: { name: "The Gazette", url: "https://example.com/lamps", date: "2026-12-05" },
  hero: { movie: 1, caption: "A lamp" },
  blocks: [
    { type: "heading", text: "The Lamp" },
    { type: "text", text: "See [The Lamp](movie:1), [Wick](movie:3) and [Lost](movie:404)." },
    { type: "image", movie: 2 },
    { type: "image", movie: 404 },
    { type: "titles", movies: [1, 2, 404] },
    { type: "titles", movies: [404] },
  ],
};

async function start(options: { radarr?: "ok" | "down" | "off"; stories?: Record<string, object> } = {}) {
  const world = { metadata: true, radarr: options.radarr ?? "ok", asked: [] as string[] };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.origin === "https://api.radarr.video") {
      world.asked.push(url.pathname);
      const id = Number(url.pathname.split("/").pop());
      if (!world.metadata || id > 3) return new Response("{}", { status: 404 });
      return Response.json({
        TmdbId: id, Title: ["The Lamp", "Oil", "Wick"][id - 1], Year: 1990 + id,
        Images: [{ CoverType: "Poster", Url: image(`p${id}`) }, { CoverType: "Fanart", Url: image(`f${id}`) }],
      });
    }
    if (url.origin === "http://radarr.test:7878" && url.pathname === "/api/v3/movie" && world.radarr === "ok") {
      return Response.json([{ id: 70, tmdbId: 1, title: "The Lamp", year: 1991, hasFile: true }, { id: 71, tmdbId: 2, title: "Oil", year: 1992 }]);
    }
    throw new TypeError("fetch failed");
  }));
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-stories-"));
  onTestFinished(() => rmSync(serverDir, { recursive: true, force: true }));
  const storiesDir = path.join(serverDir, "stories");
  mkdirSync(storiesDir);
  for (const [id, story] of Object.entries(options.stories ?? { lamps: STORY })) writeFileSync(path.join(storiesDir, `${id}.json`), JSON.stringify(story));
  const app = await buildServer({
    storiesDir,
    host: "127.0.0.1", port: 4000, serverDir, frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500, releaseTimeoutMs: 500, searchTimeoutMs: 500, sessionTtlMs: 3_600_000,
    stateDir: path.join(serverDir, "state"), cookieSecure: "auto",
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878", ...(world.radarr === "off" ? {} : { apiKey: "key" }) },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" }, prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
  } as unknown as AppConfig, { onResponse: contract.check });
  onTestFinished(() => app.close());
  const cookie = `churn_session=${app.sessionStore.create({ id: "ada", name: "x", isAdmin: true }, "token").cookieValue}`;
  const call = (method: "GET" | "PUT" | "DELETE", url: string, signedIn = true, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: signedIn ? { cookie } : {}, ...(payload ? { payload } : {}) });
  return { world, get: (url: string, signedIn?: boolean) => call("GET", url, signedIn), call, storiesDir };
}

describe("stories", () => {
  it("shows each story with its movies", async () => {
    const { get } = await start();
    expect((await get("/stories")).json()).toEqual({
      stories: [{ id: "lamps", title: "Films About Lamps", kicker: "Made up", imageUrl: proxied("f1") }],
    });
    const story = (await get("/stories/lamps")).json();
    expect(story).toMatchObject({
      id: "lamps", byline: "By Alex Example", source: STORY.source,
      imageUrl: proxied("f1"), imageCaption: "A lamp", mentioned: ["movie:3"], libraryState: "ok",
    });
    // A movie or picture that can't be found is left out, not shown broken.
    expect(story.blocks).toEqual([
      { type: "heading", text: "The Lamp" },
      { type: "text", text: STORY.blocks[1]!.text },
      { type: "image", imageUrl: proxied("f2") },
      { type: "titles", titles: ["movie:1", "movie:2"] },
    ]);
    expect(story.titles.map((title: Record<string, unknown>) => [title.key, title.inLibrary, title.available, title.radarrId])).toEqual([
      ["movie:1", true, true, 70], ["movie:2", true, false, 71], ["movie:3", false, undefined, undefined],
    ]);
  });

  it("only shows them to people who signed in, and looks nowhere outside its folder", async () => {
    const { get } = await start();
    expect((await get("/stories", false)).statusCode).toBe(401);
    expect((await get("/stories/lamps", false)).statusCode).toBe(401);
    for (const id of ["gone", "..%2Fsecrets", "Lamps", "a--b", "x".repeat(81)]) {
      expect((await get(`/stories/${id}`)).statusCode).toBe(404);
    }
  });

  it("can't be changed from outside, even by an administrator", async () => {
    const { call, get, storiesDir } = await start();
    expect((await call("PUT", "/stories/mine", true, STORY)).statusCode).toBe(404);
    expect((await call("DELETE", "/stories/lamps")).statusCode).toBe(404);
    expect(readdirSync(storiesDir)).toEqual(["lamps.json"]);
    expect((await get("/stories/lamps")).statusCode).toBe(200);
  });

  it.each(["down", "off"] as const)("still reads with Radarr %s, without saying what's owned", async (radarr) => {
    const { get } = await start({ radarr });
    const story = (await get("/stories/lamps")).json();
    expect(story.libraryState).toBe("unavailable");
    expect(story.titles.map((title: { inLibrary: unknown }) => title.inLibrary)).toEqual([null, null, null]);
  });

  it("keeps its text when no movie can be looked up", async () => {
    const { get, world } = await start({ radarr: "off" });
    world.metadata = false;
    const story = (await get("/stories/lamps")).json();
    expect(story.blocks.map((block: { type: string }) => block.type)).toEqual(["heading", "text"]);
    expect(story.titles).toEqual([]);
    expect(story.imageUrl).toBeUndefined();
  });

  it("keeps the directors on a page of their own, in their order", async () => {
    const director = (order: number) => ({ order, portrait: `https://image.tmdb.org/t/p/h632/d${order}.jpg` });
    const { get, world } = await start({
      stories: {
        lamps: STORY,
        second: { ...STORY, title: "Bo Second", subtitle: "Quiet", director: director(2) },
        first: { ...STORY, title: "Zed First", director: { ...director(1), films: [
          { title: "Lamp", poster: "https://image.tmdb.org/t/p/w342/lamp.jpg" }, { title: "Elsewhere", poster: "https://example.com/x.jpg" },
        ] } },
      },
    });
    const portrait = (order: number) => `/api/search/images/radarr?url=${encodeURIComponent(director(order).portrait)}`;
    expect((await get("/directors")).json()).toEqual({
      directors: [
        {
          id: "first", title: "Zed First", imageUrl: portrait(1),
          films: [{ title: "Lamp", imageUrl: `/api/search/images/radarr?url=${encodeURIComponent("https://image.tmdb.org/t/p/w342/lamp.jpg")}` }],
        },
        { id: "second", title: "Bo Second", subtitle: "Quiet", imageUrl: portrait(2) },
      ],
    });
    // The pictures are in the files, so the page asks nobody for anything.
    expect(world.asked).toEqual([]);
    expect((await get("/stories")).json().stories.map((story: { id: string }) => story.id)).toEqual(["lamps"]);
    expect((await get("/stories/first")).json()).toMatchObject({ title: "Zed First", director: true });
    expect((await get("/stories/lamps")).json().director).toBeUndefined();
    expect((await get("/directors", false)).statusCode).toBe(401);
  });

  it("keeps guides out of the stories", async () => {
    const { get } = await start({ stories: { lamps: STORY, "film-noir": { ...STORY, title: "Film noir", guide: { order: 1, films: [] } } } });
    expect((await get("/stories")).json().stories.map((story: { id: string }) => story.id)).toEqual(["lamps"]);
  });

  it("skips a damaged file and lists the newest first", async () => {
    const { get, storiesDir } = await start({
      stories: {
        older: { ...STORY, title: "Older", source: { name: "x", date: "2025-01-01" } },
        undated: { ...STORY, title: "Undated", source: undefined },
        newer: STORY,
        shapeless: { title: "No blocks" },
      },
    });
    writeFileSync(path.join(storiesDir, "broken.json"), "{");
    const { stories } = (await get("/stories")).json();
    expect(stories.map((story: { id: string }) => story.id)).toEqual(["newer", "older", "undated"]);
  });
});

const shipped = fileURLToPath(new URL("../../stories", import.meta.url));
describe("the stories in this repository", () => {
  it("have thirty-three directors, each in a place of their own", () => {
    const places = readdirSync(shipped)
      .flatMap((name) => (JSON.parse(readFileSync(path.join(shipped, name), "utf8")) as StoryFile).director?.order ?? []);
    expect(places.sort((a, b) => a - b)).toEqual(Array.from({ length: 33 }, (_, index) => index + 1));
  });

  it("have ten guides, each to a subject and in a place of its own", () => {
    const guides = readdirSync(shipped).flatMap((name) => {
      const { guide, title } = JSON.parse(readFileSync(path.join(shipped, name), "utf8")) as StoryFile;
      return guide ? [{ order: guide.order, title, id: name.slice(0, -".json".length) }] : [];
    });
    expect(guides.map(({ order }) => order).sort((a, b) => a - b)).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    // By any other name, nobody could open it.
    for (const { id, title } of guides) expect(guideTopic(id)?.name).toBe(title);
  });

  it.each(readdirSync(shipped))("%s can be shown", (name) => {
    expect(name.endsWith(".json") && isStoryId(name.slice(0, -".json".length))).toBe(true);
    const story: unknown = JSON.parse(readFileSync(path.join(shipped, name), "utf8"));
    expect(Check(StoryFile, story)).toBe(true);
    const { director, guide, hero, blocks } = story as StoryFile;
    if (director) {
      expect(isAllowedArtworkUrl(director.portrait)).toBe(true);
      expect(director.films?.map(({ poster }) => isAllowedArtworkUrl(poster))).toEqual([true, true, true]);
    }
    if (guide) expect(guide.films.map(({ poster }) => isAllowedArtworkUrl(poster))).toEqual([true, true, true]);
    for (const picture of [hero, ...blocks.filter((block) => block.type === "image")]) {
      if (picture) expect(picture.url === undefined ? picture.movie : isAllowedArtworkUrl(picture.url)).toBeTruthy();
    }
  });
});
