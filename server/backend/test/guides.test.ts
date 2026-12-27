import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { createConnectionStore } from "../src/connections.js";
import { findGuideTopic, guideGroups, guideIdeas, guideTopic } from "../src/guide-topics.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { buildServer } from "../src/server.js";
import { GUIDE_CHECK_SYSTEM, GUIDE_RESEARCH_SYSTEM, readResearch } from "../src/upstream/claude.js";
import { createContractChecker } from "./support/api-contract-check.js";
import { claudeStream } from "./support/claude-stream.js";

const contract = createContractChecker();
beforeEach(() => clearMetadataCache());
afterEach(() => {
  contract.assertClean();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LAMPS = "Lamps were hung low so that faces fall in and out of shadow.";
const START = "The Keeper, Night Harbour and The Second Lamp are often named as the place to begin.";
const ARTICLE = [
  "Film noir is a kind of film about people in trouble after dark.",
  `== Visual style ==\n${LAMPS} ${"More was written about how they were made. ".repeat(90)}`,
  `== Classics ==\n${START}`,
].join("\n\n");
const CRITIC = "I always tell people to watch Fog Signal with the lights off";
const MAKER = "we could not afford a second lamp, so we used the one we had twice";
const PAGES = [
  { url: "https://www.lampmagazine.test/fog_(1971)", title: "On [Fog] Signal", cited_text: CRITIC },
  { url: "https://institute.test/interview", title: "An interview", cited_text: MAKER },
];

const guide = () => ({
  line: { text: "Trouble after dark", evidence: ["about people in trouble after dark"] },
  sections: [
    { heading: "What it is", films: [], paragraphs: [
      { text: "People get into *trouble* after [dark](https://elsewhere.test).", evidence: ["about people in trouble after dark"] },
      { text: "Made up.", evidence: ["these words are in no source at all"] },
    ] },
    { heading: "What to look for", films: [], paragraphs: [
      { text: "Look at the low lamps.", evidence: ["Lamps were hung low so that faces"] },
      { text: "There was one lamp.", evidence: ["we used the one we had twice"] },
    ] },
    { heading: "Where to start", paragraphs: [
      { text: "Begin with *The Keeper*.", evidence: ["often named as the place to begin"] },
      { text: "One critic likes *Fog Signal* in the dark.", evidence: ["watch Fog Signal with the lights off"] },
    ], films: [
      { title: "The Keeper", year: 1960 }, { title: "Night Harbour", year: 1950 }, { title: "Fog Signal", year: 1971 },
      { title: "The Keeper", year: 1960 }, { title: "Named Nowhere", year: 1980 }, { title: "The Second Lamp", year: 1970 },
    ] },
  ],
});

/** Every outside service, existing only in the test. */
class FakeWorld {
  article = ARTICLE;
  radarrDown = false;
  pages = PAGES;
  wrong: number[] = [];
  answer: object = guide();
  stream: { before?: number; gate?: Promise<void> } = {};
  asked: Array<{ kind: "research" | "write" | "check"; body: Record<string, any> }> = [];
  films = [["The Keeper", 1960], ["Night Harbour", 1950], ["The Second Lamp", 1970], ["Fog Signal", 1971], ["Named Nowhere", 1980]]
    .map(([title, year], index) => ({ tmdbId: 900 + index, title: title as string, year: year as number }));

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    switch (url.host) {
      case "jellyfin.test:8096":
        return Response.json(url.pathname === "/Users" ? [] : { Items: [], TotalRecordCount: 0 });
      case "api.radarr.video": {
        const film = this.films.find(({ tmdbId }) => tmdbId === Number(url.pathname.split("/").pop()));
        return film ? Response.json({ TmdbId: film.tmdbId, Title: film.title, Year: film.year, Images: [
          { CoverType: "Fanart", Url: `https://image.tmdb.org/t/p/original/f${film.tmdbId}.jpg` },
        ] }) : new Response("{}", { status: 404 });
      }
      case "radarr.test:7878": {
        if (this.radarrDown) return new Response("", { status: 503 });
        const term = url.searchParams.get("term");
        if (url.pathname === "/api/v3/movie") return Response.json([{ id: 1, tmdbId: 900, title: "The Keeper", year: 1960, hasFile: true }]);
        return Response.json(term ? this.films.filter((film) => term.startsWith(film.title)) : []);
      }
      case "en.wikipedia.org":
        return Response.json({ query: { pages: [{ extract: this.article }] } });
      case "api.anthropic.com": {
        const body = JSON.parse(String(init?.body));
        const { model } = body;
        if (body.system === GUIDE_RESEARCH_SYSTEM) {
          this.asked.push({ kind: "research", body });
          return claudeStream({ model, text: "Notes on Fog Signal (1971).", cited: this.pages, searches: 3 });
        }
        if (body.system === GUIDE_CHECK_SYSTEM) {
          this.asked.push({ kind: "check", body });
          return claudeStream({ model, text: JSON.stringify({ wrong: this.wrong }) });
        }
        this.asked.push({ kind: "write", body });
        return claudeStream({ model, text: JSON.stringify(this.answer), ...this.stream });
      }
    }
    throw new TypeError(`Nothing may reach ${url.host}`);
  }

  kinds() { return this.asked.map(({ kind }) => kind); }
}

async function start(world: FakeWorld, options: { dir?: string; off?: boolean; monthlyLimitCents?: number; stories?: Record<string, object>; subjects?: Record<string, object> } = {}) {
  vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => world.fetch(input, init)));
  const serverDir = options.dir ?? mkdtempSync(path.join(tmpdir(), "churn-guides-"));
  if (!options.dir) onTestFinished(() => rmSync(serverDir, { recursive: true, force: true }));
  const stateDir = path.join(serverDir, "state");
  const storiesDir = path.join(serverDir, "stories");
  mkdirSync(storiesDir, { recursive: true });
  for (const [id, story] of Object.entries(options.stories ?? {})) writeFileSync(path.join(storiesDir, `${id}.json`), JSON.stringify(story));
  const subjectsFile = path.join(serverDir, "subjects.json");
  if (options.subjects) writeFileSync(subjectsFile, JSON.stringify(options.subjects));
  const store = createConnectionStore({ stateDir });
  await store.connectClaude("claude-secret-key", "Ada");
  await store.setClaudeOptions({ enabled: !options.off, monthlyLimitCents: options.monthlyLimitCents ?? 500 });
  const app = await buildServer({
    host: "127.0.0.1", port: 4000, serverDir, storiesDir, subjectsFile, frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500, releaseTimeoutMs: 500, searchTimeoutMs: 500, sessionTtlMs: 3_600_000, stateDir, cookieSecure: "auto",
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878", apiKey: "key" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" }, prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
  } as unknown as AppConfig, { onResponse: contract.check });
  onTestFinished(() => app.close());
  const cookie = `churn_session=${app.sessionStore.create({ id: "kid", name: "kid", isAdmin: false }, "jellyfin-token").cookieValue}`;
  const call = (method: "GET" | "POST", url: string) => app.inject({ method, url: `/api/v1${url}`, headers: { cookie } });
  const get = async (url: string) => (await call("GET", url)).json();
  const post = async (url: string) => (await call("POST", url)).json();
  const settled = (id = "film-noir") => vi.waitFor(async () => {
    const now = await get(`/guides/${id}`);
    expect(now.state).not.toBe("writing");
    return now;
  }, { timeout: 5000, interval: 5 });
  return { call, get, post, settled, serverDir };
}

describe("what a guide is offered for", () => {
  it.each([
    ["film noir", "Film noir"], ["Noir", "Film noir"], ["films noirs", "Film noir"], ["best heist movies", "Heist films"],
    ["guide to the french new wave", "French New Wave"], ["french new", "French New Wave"], ["akira kurosawa", "Akira Kurosawa"],
    ["films about time travel", "Time travel in films"], ["pedro almodovar", "Pedro Almodóvar"],
  ])("%s", (query, name) => expect(findGuideTopic(query)?.name).toBe(name));

  it.each(["", "the", "psycho", "inception", "kurosawa", "third", "films"])("not for %j", (query) =>
    expect(findGuideTopic(query)).toBeUndefined());

  it("goes by the person a search turned out to be for", () => {
    expect(findGuideTopic("kurosawa", "Akira Kurosawa")).toMatchObject({ name: "Akira Kurosawa", director: true });
  });

  it("has an id that leads back to it", () => {
    expect(guideTopic(findGuideTopic("film noir")!.id)?.article).toBe("Film noir");
    expect(guideTopic("../secrets")).toBeUndefined();
  });
});

describe("a guide", () => {
  it("is written when anyone asks, from the article and the web, and kept for everyone", async () => {
    const world = new FakeWorld();
    const { get, post, settled, serverDir } = await start(world);
    expect(await get("/guides/film-noir")).toEqual({ state: "ready", id: "film-noir", title: "Film noir" });
    expect((await get("/guides")).guides).toEqual([]);
    expect(world.asked).toEqual([]);

    expect((await post("/guides/film-noir")).state).toBe("writing");
    const { state, story } = await settled();
    expect(state).toBe("ok");
    expect(story).toMatchObject({ title: "Film noir", kicker: "Guide", subtitle: "Trouble after dark", byline: "Written by Claude. It can be wrong." });
    expect(story.blocks.map((block: any) => block.type === "titles" ? block.titles : block.text)).toEqual([
      "What it is", "People get into *trouble* after dark.",
      "What to look for", "Look at the low lamps.\n\nThere was one lamp.",
      "Where to start", "Begin with *The Keeper*.\n\nOne critic likes *Fog Signal* in the dark.",
      ["movie:900", "movie:901", "movie:903", "movie:902"],
      "Read more",
      "[An interview](https://institute.test/interview), institute.test\n\n[On Fog Signal](https://www.lampmagazine.test/fog_%281971%29), lampmagazine.test",
    ]);
    expect(world.kinds()).toEqual(["research", "write", "check"]);

    await post("/guides/film-noir");
    const again = await start(world, { dir: serverDir });
    expect((await again.get("/guides/film-noir")).state).toBe("ok");
    expect((await again.get("/guides")).guides).toMatchObject([{ id: "film-noir", title: "Film noir", imageUrl: expect.any(String) }]);
    expect(world.asked).toHaveLength(3);
  });

  it("searches the web for the subject alone, and never says who asked", async () => {
    const world = new FakeWorld();
    const { post, settled, serverDir } = await start(world);
    await post("/guides/film-noir");
    await settled();
    const { body } = world.asked[0]!;
    expect(JSON.parse(body.messages[0].content)).toEqual({ subject: "Film noir" });
    expect(body.tools).toMatchObject([{ name: "web_search", blocked_domains: expect.arrayContaining(["wikipedia.org"]) }]);
    expect(JSON.stringify(world.asked)).not.toMatch(/\bkid\b|\bAda\b/);
    // Two answers of 500 tokens in and 1000 out, the same from the cheaper model that searches, and three searches at a cent each.
    expect(createConnectionStore({ stateDir: path.join(serverDir, "state") }).spent()).toBe(2 * (500 * 4 + 1000 * 20) + (500 * 2 + 1000 * 10) + 3 * 10_000);
  });

  it("leaves out what the check finds wrong", async () => {
    const world = new FakeWorld();
    world.wrong = [5];
    const { post, settled } = await start(world);
    await post("/guides/film-noir");
    const text = JSON.stringify((await settled()).story);
    expect(text).toContain("One critic likes");
    expect(text).not.toContain("Begin with");
  });

  it("pays for one search, and nothing else, when the web gives too little", async () => {
    const world = new FakeWorld();
    world.pages = [PAGES[0]!, { ...PAGES[0]!, url: "https://lampmagazine.test/other" }, { ...PAGES[0]!, url: "https://not a host/" }];
    const { get, post, settled } = await start(world);
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("unsourced");
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("unsourced");
    expect(world.kinds()).toEqual(["research"]);
    expect((await get("/guides")).guides).toEqual([]);
  });

  it("doesn't pay for research or writing twice when films couldn't be looked up", async () => {
    const world = new FakeWorld();
    world.radarrDown = true;
    const { post, settled } = await start(world);
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("unavailable");
    world.radarrDown = false;
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("ok");
    expect(world.kinds()).toEqual(["research", "write", "check", "check"]);
  });

  it("is written afresh, from the same research, when the last draft came out too thin", async () => {
    const world = new FakeWorld();
    world.wrong = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    const { post, settled } = await start(world);
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("unavailable");
    world.wrong = [];
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("ok");
    expect(world.kinds()).toEqual(["research", "write", "check", "write", "check"]);
  });

  it("shows its finished sections while the rest is written, to whoever looks", async () => {
    const world = new FakeWorld();
    let finish = () => {};
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    world.stream = { before: JSON.stringify(world.answer).indexOf("Where to start"), gate };
    const { get, post, settled } = await start(world);
    await post("/guides/film-noir");
    await vi.waitFor(async () => {
      const now = await get("/guides/film-noir");
      expect(now.state).toBe("writing");
      expect(now.story?.blocks[1]).toMatchObject({ type: "text", text: "People get into *trouble* after dark." });
      expect(JSON.stringify(now.story)).not.toContain("Made up");
    }, { timeout: 5000, interval: 5 });
    finish();
    expect((await settled()).state).toBe("ok");
  });

  it("costs nothing when too little is written about the subject, Claude is off or the limit is near", async () => {
    const thin = new FakeWorld();
    thin.article = "Film noir is a kind of film.";
    const first = await start(thin);
    await first.post("/guides/film-noir");
    expect((await first.settled()).state).toBe("unsourced");
    expect((await first.get("/search?q=film%20noir")).guide).toBeUndefined();

    const off = await start(thin, { off: true });
    expect((await off.post("/guides/film-noir")).state).toBe("off");
    expect((await off.get("/search?q=film%20noir")).guide).toBeUndefined();

    const poor = await start(new FakeWorld(), { monthlyLimitCents: 20 });
    await poor.post("/guides/film-noir");
    expect((await poor.settled()).state).toBe("limit");
    expect(thin.asked).toEqual([]);
  });

  it("isn't written for just anything", async () => {
    const { call } = await start(new FakeWorld());
    expect((await call("POST", "/guides/my-neighbour")).statusCode).toBe(404);
  });
});

describe("browsing", () => {
  it("lists every subject once, in groups, by name", () => {
    const groups = guideGroups();
    expect(groups.map(({ title }) => title)).toEqual(["Genres", "Movements", "Countries", "Filmmaking"]);
    const all = groups.flatMap(({ topics }) => topics);
    expect(all.length).toBeGreaterThan(190);
    expect(new Set(all.map(({ id }) => id)).size).toBe(all.length);
    expect(all.some(({ director }) => director)).toBe(false);
    expect(groups[2]!.topics[0]!.name).toBe("African cinema");
  });

  it("suggests others each day, from every group within two, and never one that is taken", () => {
    const day = (number: number, isOpen = (_: { id: string }) => true) =>
      guideIdeas(new Date(number * 86_400_000), isOpen).map(({ id }) => id);
    expect(day(0)).toHaveLength(6);
    expect(new Set([0, 1, 2, 3, 4].flatMap((number) => day(number))).size).toBe(30);
    expect(day(5)).toEqual(day(0));
    expect(day(0, ({ id }) => id !== "film-noir")).toEqual([...day(0).slice(1), day(1)[0]]);
    const groupOf = (id: string) => guideGroups().find(({ topics }) => topics.some((topic) => topic.id === id))!.title;
    for (const number of [0, 1, 2, 3, 4]) {
      expect(new Set([...day(number), ...day((number + 1) % 5)].map(groupOf)).size).toBe(4);
    }
  });

  it("costs nothing, and marks the ones that are written", async () => {
    const world = new FakeWorld();
    const { get, post, settled } = await start(world);
    const noir = async () => (await get("/guides")).groups[0].subjects.find(({ id }: { id: string }) => id === "film-noir");
    expect(await noir()).toEqual({ state: "ready", id: "film-noir", title: "Film noir" });
    expect((await get("/guides")).ideas).toHaveLength(6);
    expect(world.asked).toEqual([]);
    await post("/guides/film-noir");
    await settled();
    expect(await noir()).toMatchObject({ state: "ok", subtitle: "Trouble after dark" });
    const after = await get("/guides");
    expect(after.guides).toHaveLength(1);
    expect(after.ideas.map(({ id }: { id: string }) => id)).not.toContain("film-noir");
  });

  it("has nothing to offer with Claude off", async () => {
    const { get } = await start(new FakeWorld(), { off: true });
    expect(await get("/guides")).toEqual({ guides: [], ideas: [], groups: [] });
  });
});

describe("a guide that comes with Churn", () => {
  const own = (title: string, order: number, movies: number[]) => ({
    title, subtitle: "Always here", kicker: "Guide",
    guide: { order },
    blocks: [{ type: "text", text: "Words, and [Fog Signal](movie:903)." }, { type: "titles", movies }],
  });
  const stories = { "film-noir": own("Film noir", 2, [900, 901]), "heist-films": own("Heist films", 1, [901]) };
  const ids = (guides: Array<{ id: string }>) => guides.map(({ id }) => id);

  it("is there with Claude off", async () => {
    const { get } = await start(new FakeWorld(), { off: true, stories });
    const { guides, ideas, groups } = await get("/guides");
    expect(ids(guides)).toEqual(["heist-films", "film-noir"]);
    expect(ideas).toEqual([]);
    expect(groups.map(({ subjects }: { subjects: Array<{ id: string }> }) => ids(subjects))).toEqual([["film-noir", "heist-films"]]);
    expect(await get("/guides/film-noir")).toMatchObject({ state: "ok", title: "Film noir", story: { kicker: "Guide" } });
    expect((await get("/search?q=heist")).guide).toMatchObject({ state: "ok", id: "heist-films", subtitle: "Always here" });
    expect((await get("/guides/giallo")).state).toBe("off");
    expect((await get("/search?q=giallo")).guide).toBeUndefined();
  });

  it("is never written again, nor offered as something to write", async () => {
    const world = new FakeWorld();
    const { get, post } = await start(world, { stories });
    expect((await post("/guides/film-noir")).state).toBe("ok");
    expect(world.asked).toEqual([]);
    const { ideas, groups } = await get("/guides");
    expect(ids(ideas)).not.toContain("film-noir");
    expect(groups[0].subjects.find(({ id }: { id: string }) => id === "film-noir").state).toBe("ok");
  });

  it("takes the place of one the household had written before", async () => {
    const world = new FakeWorld();
    const first = await start(world);
    await first.post("/guides/film-noir");
    await first.settled();
    const { get } = await start(world, { dir: first.serverDir, stories });
    const { guides } = await get("/guides");
    expect(ids(guides)).toEqual(["heist-films", "film-noir"]);
    expect(guides[1].subtitle).toBe("Always here");
  });

  it("is named on the pages of the movies it recommends", async () => {
    const { get, call } = await start(new FakeWorld(), { off: true, stories });
    expect(ids((await get("/guides/movie/901")).guides)).toEqual(["heist-films", "film-noir"]);
    expect(ids((await get("/guides/movie/900")).guides)).toEqual(["film-noir"]);
    // Only mentioned in passing.
    expect((await get("/guides/movie/903")).guides).toEqual([]);
    expect((await call("GET", "/guides/movie/nought")).statusCode).toBe(400);
  });

  it("is joined there by directors and stories", async () => {
    const { guide: _, ...plain } = own("Lamps", 1, [901]);
    const { get } = await start(new FakeWorld(), { off: true, stories: {
      ...stories, lamps: plain, "ada-example": { ...plain, title: "Ada Example", director: { order: 1, portrait: "https://image.tmdb.org/t/p/w342/ada.jpg", films: [{ title: "The Keeper", poster: "https://image.tmdb.org/t/p/w342/keeper.jpg" }] } },
    } });
    const found = await get("/guides/movie/901");
    expect(ids(found.guides)).toEqual(["heist-films", "film-noir"]);
    expect(ids(found.stories)).toEqual(["ada-example", "lamps"]);
    expect(found.stories[0].films).toHaveLength(1);
    expect((await get("/guides/movie/900")).stories).toEqual([]);
  });

  it("is joined there by the household's own", async () => {
    const { get, post, settled } = await start(new FakeWorld(), { stories: { "heist-films": stories["heist-films"] } });
    await post("/guides/film-noir");
    await settled();
    expect(ids((await get("/guides/movie/901")).guides)).toEqual(["heist-films", "film-noir"]);
  });
});

describe("a subject's films", () => {
  const subject = (picture: string, related: string[], ...rows: number[][]) => ({
    line: `About ${picture}`, picture: `https://image.tmdb.org/t/p/original/${picture}.jpg`, related,
    rows: rows.map((films, index) => ({ title: `Row ${index + 1}`, films: films.map((id) => ({ title: "A film", id })) })),
  });
  const subjects = {
    "film-noir": subject("lamp", ["heist-films", "giallo"], [900, 901], [902, 999]),
    "heist-films": subject("safe", ["film-noir"], [903]),
  };
  const own = {
    title: "Film noir", subtitle: "Always here", kicker: "Guide", guide: { order: 1 }, hero: { movie: 902 },
    blocks: [{ type: "text", text: "Words, and [Night Harbour](movie:901)." }, { type: "titles", movies: [900] }],
  };
  const ids = (guides: Array<{ id: string }>) => guides.map(({ id }) => id);

  it("are there with Claude off, with a picture and somewhere to go next", async () => {
    const { get } = await start(new FakeWorld(), { off: true, subjects });
    const { films, related } = await get("/guides/film-noir/films");
    expect(films).toMatchObject({ title: "Film noir", subtitle: "About lamp", imageUrl: expect.stringContaining("w1280%2Flamp.jpg"), libraryState: "ok" });
    // One that can't be found is left out.
    expect(films.blocks).toEqual([
      { type: "heading", text: "Row 1" }, { type: "titles", titles: ["movie:900", "movie:901"] },
      { type: "heading", text: "Row 2" }, { type: "titles", titles: ["movie:902"] },
    ]);
    expect(films.titles[0]).toMatchObject({ title: "The Keeper", available: true, radarrId: 1 });
    // Giallo has neither films here nor, without Claude, a guide.
    expect(related).toEqual([{ state: "ready", id: "heist-films", title: "Heist films", subtitle: "About safe", imageUrl: expect.stringContaining("w780%2Fsafe.jpg") }]);
    const { groups, ideas } = await get("/guides");
    expect(groups.map(({ title, subjects }: any) => [title, ids(subjects)])).toEqual([["Genres", ["film-noir", "heist-films"]]]);
    expect(ids(ideas).every((id) => id in subjects)).toBe(true);
    expect((await get("/search?q=heist")).guide).toMatchObject({ id: "heist-films", imageUrl: expect.any(String) });
    expect((await get("/guides/heist-films")).state).toBe("off");
  });

  it("follow a finished guide with only what it doesn't show", async () => {
    const world = new FakeWorld();
    const { get } = await start(world, { subjects, stories: { "film-noir": own } });
    const { films } = await get("/guides/film-noir/films");
    expect(films.blocks).toEqual([{ type: "heading", text: "More to Watch" }, { type: "titles", titles: ["movie:901", "movie:902"] }]);
    expect(films.imageUrl).toBeUndefined();
    expect((await get("/guides")).guides[0].imageUrl).toContain("w780%2Flamp.jpg");
    expect(world.asked).toEqual([]);
  });

  it("are left out when a guide shows them all, or there are none", async () => {
    const { get, call } = await start(new FakeWorld(), { subjects, stories: { "heist-films": { ...own, title: "Heist films", blocks: [{ type: "titles", movies: [903] }] } } });
    expect(await get("/guides/heist-films/films")).toEqual({ related: [expect.objectContaining({ id: "film-noir" })] });
    const giallo = await get("/guides/giallo/films");
    expect(giallo.films).toBeUndefined();
    expect(giallo.related).toHaveLength(6);
    expect((await call("GET", "/guides/nothing/films")).statusCode).toBe(404);
  });

  it("stay when too little is written for a guide", async () => {
    const world = new FakeWorld();
    world.article = "Short.";
    world.pages = [];
    const { get, post, settled } = await start(world, { subjects });
    await post("/guides/film-noir");
    expect((await settled()).state).toBe("unsourced");
    expect(ids((await get("/guides")).groups[0].subjects)).toContain("film-noir");
    expect((await get("/guides/film-noir/films")).films.blocks).toHaveLength(4);
  });
});

describe("searching", () => {
  it("offers a guide without asking anybody, and the finished one after that", async () => {
    const world = new FakeWorld();
    const { get, post, settled } = await start(world);
    expect((await get("/search?q=film%20noir")).guide).toEqual({ state: "ready", id: "film-noir", title: "Film noir" });
    expect((await get("/search?q=the%20keeper")).guide).toBeUndefined();
    expect(world.asked).toEqual([]);
    await post("/guides/film-noir");
    await settled();
    expect((await get("/search?q=noir")).guide).toEqual({ state: "ok", id: "film-noir", title: "Film noir", subtitle: "Trouble after dark" });
  });

  it("offers Churn's own story about a director, even with Claude off", async () => {
    const story = {
      title: "Akira Kurosawa", subtitle: "Rain and wind", director: { order: 1, portrait: "https://image.tmdb.org/t/p/original/a.jpg" },
      blocks: [{ type: "text", text: "Words." }],
    };
    const { get } = await start(new FakeWorld(), { off: true, stories: { "akira-kurosawa-films": story } });
    expect((await get("/search?q=akira%20kurosawa")).guide).toEqual({
      state: "ok", id: "akira-kurosawa-films", title: "Akira Kurosawa", subtitle: "Rain and wind", written: true,
    });
  });
});

it("reads only web pages out of what was found, each passage once", () => {
  const citation = { type: "web_search_result_location", encrypted_index: "x", url: "https://a.test/1", title: null, cited_text: "words" };
  expect(readResearch([
    { type: "text", text: "One. ", citations: [citation, citation] },
    { type: "text", text: "Two.", citations: [{ ...citation, url: "javascript:alert(1)" }] },
  ] as any)).toEqual({ notes: "One. Two.", passages: [{ url: "https://a.test/1", title: "a.test", text: "words" }] });
});
