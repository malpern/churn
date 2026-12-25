import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { StoryFile } from "../src/schemas/stories.js";
import { buildServer } from "../src/server.js";
import { isStoryId, storyProblem } from "../src/stories.js";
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

async function start(options: { radarr?: "ok" | "down" | "off"; builtIn?: Record<string, object> } = {}) {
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
  for (const [id, story] of Object.entries(options.builtIn ?? {})) writeFileSync(path.join(storiesDir, `${id}.json`), JSON.stringify(story));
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
  const cookie = (isAdmin: boolean) =>
    `churn_session=${app.sessionStore.create({ id: isAdmin ? "ada" : "kim", name: "x", isAdmin }, "token").cookieValue}`;
  const admin = cookie(true);
  const member = cookie(false);
  const call = (method: "GET" | "PUT" | "DELETE", url: string, who?: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers: who ? { cookie: who } : {}, ...(payload ? { payload } : {}) });
  return { world, call, admin, member, directory: path.join(serverDir, "state", "stories") };
}

describe("stories", () => {
  it("shows everyone what an administrator adds, with its movies", async () => {
    const { call, admin, member, directory } = await start();
    expect((await call("GET", "/stories", member)).json()).toEqual({ stories: [] });
    expect((await call("PUT", "/stories/lamps", admin, STORY)).statusCode).toBe(204);
    expect(statSync(path.join(directory, "lamps.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(directory)).toEqual(["lamps.json"]);

    expect((await call("GET", "/stories", member)).json()).toEqual({
      stories: [{ id: "lamps", title: "Films About Lamps", kicker: "Made up", imageUrl: proxied("f1"), builtIn: false }],
    });
    const story = (await call("GET", "/stories/lamps", member)).json();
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

  it("lets only administrators change them, and only people who signed in read them", async () => {
    const { call, admin, member } = await start();
    await call("PUT", "/stories/lamps", admin, STORY);
    expect((await call("PUT", "/stories/lamps", member, STORY)).statusCode).toBe(403);
    expect((await call("DELETE", "/stories/lamps", member)).statusCode).toBe(403);
    expect((await call("GET", "/stories")).statusCode).toBe(401);
    expect((await call("GET", "/stories/lamps")).statusCode).toBe(401);
    expect((await call("DELETE", "/stories/lamps", admin)).statusCode).toBe(204);
    expect((await call("GET", "/stories/lamps", member)).statusCode).toBe(404);
  });

  it("refuses a story it couldn't show, and names outside its folder", async () => {
    const { call, admin } = await start();
    const put = async (id: string, story: object) => (await call("PUT", `/stories/${id}`, admin, story)).statusCode;
    expect(await put("lamps", { title: "No blocks" })).toBe(400);
    expect(await put("lamps", { ...STORY, blocks: [{ type: "video", text: "x" }] })).toBe(400);
    expect(await put("lamps", { ...STORY, blocks: [{ type: "image" }] })).toBe(400);
    expect(await put("lamps", { ...STORY, hero: { url: "https://elsewhere.test/a.jpg" } })).toBe(400);
    expect(await put("lamps", { ...STORY, source: { name: "x", url: "javascript:alert(1)" } })).toBe(400);
    for (const id of ["..%2Fescape", "Lamps", "a--b", "x".repeat(81)]) expect(await put(id, STORY)).toBe(400);
    expect((await call("GET", "/stories/..%2Fsecrets", admin)).statusCode).toBe(404);
    expect((await call("GET", "/stories", admin)).json()).toEqual({ stories: [] });
  });

  it.each(["down", "off"] as const)("still reads with Radarr %s, without saying what's owned", async (radarr) => {
    const { call, admin, member } = await start({ radarr });
    await call("PUT", "/stories/lamps", admin, STORY);
    const story = (await call("GET", "/stories/lamps", member)).json();
    expect(story.libraryState).toBe("unavailable");
    expect(story.titles.map((title: { inLibrary: unknown }) => title.inLibrary)).toEqual([null, null, null]);
  });

  it("keeps its text when no movie can be looked up", async () => {
    const { call, admin, member, world } = await start({ radarr: "off" });
    world.metadata = false;
    await call("PUT", "/stories/lamps", admin, STORY);
    const story = (await call("GET", "/stories/lamps", member)).json();
    expect(story.blocks.map((block: { type: string }) => block.type)).toEqual(["heading", "text"]);
    expect(story.titles).toEqual([]);
    expect(story.imageUrl).toBeUndefined();
  });

  it("shows the stories that ship with churn, and lets a household's own replace one", async () => {
    const { call, admin, member } = await start({ builtIn: { lamps: { ...STORY, title: "Shipped" } } });
    const titles = async () => (await call("GET", "/stories", member)).json().stories
      .map((story: { id: string; title: string; builtIn: boolean }) => [story.id, story.title, story.builtIn]);
    expect(await titles()).toEqual([["lamps", "Shipped", true]]);
    expect((await call("GET", "/stories/lamps", member)).json().title).toBe("Shipped");

    await call("PUT", "/stories/lamps", admin, { ...STORY, title: "Ours" });
    expect(await titles()).toEqual([["lamps", "Ours", false]]);
    expect((await call("GET", "/stories/lamps", member)).json().title).toBe("Ours");

    await call("DELETE", "/stories/lamps", admin);
    expect(await titles()).toEqual([["lamps", "Shipped", true]]);
  });

  it("keeps a whole story when it is saved several times at once", async () => {
    const { call, admin, directory } = await start();
    const saves = await Promise.all(["A", "B", "C", "D"].map((title) => call("PUT", "/stories/lamps", admin, { ...STORY, title })));
    expect(saves.map((save) => save.statusCode)).toEqual([204, 204, 204, 204]);
    expect(readdirSync(directory)).toEqual(["lamps.json"]);
    expect((await call("GET", "/stories/lamps", admin)).statusCode).toBe(200);
  });

  it("skips a damaged file and lists the newest first", async () => {
    const { call, admin, directory } = await start();
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "broken.json"), "{");
    await call("PUT", "/stories/older", admin, { ...STORY, title: "Older", source: { name: "x", date: "2025-01-01" } });
    await call("PUT", "/stories/undated", admin, { ...STORY, title: "Undated", source: undefined });
    await call("PUT", "/stories/newer", admin, STORY);
    const { stories } = (await call("GET", "/stories", admin)).json();
    expect(stories.map((story: { id: string }) => story.id)).toEqual(["newer", "older", "undated"]);
  });
});

const shipped = fileURLToPath(new URL("../../stories", import.meta.url));
describe("the stories that ship with churn", () => {
  it.each(readdirSync(shipped))("%s can be shown", (name) => {
    expect(name.endsWith(".json") && isStoryId(name.slice(0, -".json".length))).toBe(true);
    const story: unknown = JSON.parse(readFileSync(path.join(shipped, name), "utf8"));
    expect(Check(StoryFile, story)).toBe(true);
    expect(storyProblem(story as StoryFile)).toBeNull();
  });
});
