import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { createConnectionStore } from "../src/connections.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { buildServer } from "../src/server.js";
import { readable, supported } from "../src/title-notes.js";
import { finishedPart, readNotes } from "../src/upstream/claude.js";
import { createContractChecker } from "./support/api-contract-check.js";
import { claudeStream } from "./support/claude-stream.js";

const contract = createContractChecker();
const FILM = 900;
const EARLIER = 901;
const SEQUEL = 902;
const LATER = 903;

beforeEach(() => clearMetadataCache());
afterEach(() => {
  contract.assertClean();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SCORE = "The score uses only strings, to match the black-and-white photography.";
const LAMPS = "Lamps were hung low so that faces fall in and out of shadow.";
const FROM = "The director took the long corridor shots from Night Harbour (1950).";
const TO = "The Second Lamp (1970) borrowed its lighting from the film.";
const SERIES = "The Keeper Returns (1964) borrowed its lighting from the film too.";
const ARTICLE = [
  "The Keeper is a 1960 drama about a lonely lighthouse and the woman who runs it.",
  `== Plot ==\nThe keeper was dead all along.`,
  `== Production ==\n${SCORE} ${LAMPS} ${"More was written about how it was made. ".repeat(40)}`,
  `== Legacy ==\n${FROM} ${TO} ${SERIES}`,
].join("\n\n");

const answer = (more: object = {}) => ({
  why: { text: "A patient film about being alone.", evidence: "a 1960 drama about a lonely lighthouse" },
  notice: [
    { heading: "Only strings", text: "Listen to the score.", evidence: "The score uses only strings" },
    { heading: "Low lamps", text: "Watch the faces.", evidence: "Lamps were hung low so that faces" },
    { heading: "The ending", text: "Made up.", evidence: "the ending was filmed eleven times over" },
    { heading: "Its colour", text: "Black and white, on purpose.", evidence: "to match the black-and-white photography" },
  ],
  films: [
    { title: "Night Harbour", year: 1950, direction: "from", reason: "Its corridors.", evidence: "took the long corridor shots from Night Harbour" },
    { title: "The Second Lamp", year: 1970, direction: "to", reason: "Its light.", evidence: "The Second Lamp (1970) borrowed its lighting" },
    { title: "The Keeper Returns", year: 1964, direction: "to", reason: "Its sequel.", evidence: "The Keeper Returns (1964) borrowed its lighting" },
    { title: "Fog Signal", year: 1971, direction: "to", reason: "Not named in the words given.", evidence: "borrowed its lighting from the film" },
  ],
  ...more,
});

/** Every outside service, existing only in the test. */
class FakeWorld {
  article = ARTICLE;
  wikipediaDown = false;
  radarrDown = false;
  answer: object = answer();
  stream: { stop_reason?: string; before?: number; gate?: Promise<void> } = {};
  sent: Array<Record<string, any>> = [];
  films = new Map([
    [FILM, "The Keeper", 1960], [EARLIER, "Night Harbour", 1950], [SEQUEL, "The Keeper Returns", 1964], [LATER, "The Second Lamp", 1970],
  ].map(([TmdbId, Title, Year]) => [TmdbId as number, { TmdbId, Title: Title as string, Year, ...(TmdbId === FILM ? { Collection: { TmdbId: 9, Name: "Keeper" } } : {}) }]));

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    switch (url.host) {
      case "jellyfin.test:8096":
        return Response.json(url.pathname === "/Users" ? [] : { Items: [], TotalRecordCount: 0 });
      case "api.radarr.video": {
        if (url.pathname.includes("/collection/")) return Response.json({ TmdbId: 9, Name: "Keeper", Parts: [this.films.get(FILM), this.films.get(SEQUEL)] });
        const film = this.films.get(Number(url.pathname.split("/").pop()));
        return film ? Response.json(film) : new Response("", { status: 404 });
      }
      case "radarr.test:7878": {
        if (this.radarrDown) return new Response("", { status: 503 });
        const term = url.searchParams.get("term");
        return Response.json(term ? [...this.films.values()].filter((film) => term.startsWith(film.Title))
          .map((film) => ({ tmdbId: film.TmdbId, title: film.Title, year: film.Year })) : []);
      }
      case "www.wikidata.org":
        return Response.json(url.searchParams.get("list") === "search" ? { query: { search: [{ title: "Q1" }] } }
          : { entities: { Q1: { sitelinks: { enwiki: { title: "The Keeper (1960 film)" } } } } });
      case "en.wikipedia.org":
        return this.wikipediaDown ? new Response("", { status: 503 }) : Response.json({ query: { pages: [{ extract: this.article }] } });
      case "api.anthropic.com": {
        const body = JSON.parse(String(init?.body));
        this.sent.push(body);
        return claudeStream({ model: body.model, text: JSON.stringify(this.answer), ...this.stream });
      }
    }
    throw new TypeError(`Nothing may reach ${url.host}`);
  }
}

async function start(world: FakeWorld, options: { dir?: string; off?: boolean; monthlyLimitCents?: number } = {}) {
  vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => world.fetch(input, init)));
  const serverDir = options.dir ?? mkdtempSync(path.join(tmpdir(), "churn-notes-"));
  if (!options.dir) onTestFinished(() => rmSync(serverDir, { recursive: true, force: true, maxRetries: 4 }));
  const stateDir = path.join(serverDir, "state");
  const store = createConnectionStore({ stateDir });
  await store.connectClaude("claude-secret-key", "Ada");
  await store.setClaudeOptions({ enabled: !options.off, monthlyLimitCents: options.monthlyLimitCents ?? 500 });
  const app = await buildServer({
    host: "127.0.0.1", port: 4000, serverDir, frontendDist: path.join(serverDir, "no-frontend"),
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
  const headers = (id: string, isAdmin: boolean) => ({
    cookie: `churn_session=${app.sessionStore.create({ id, name: id, isAdmin }, "jellyfin-token").cookieValue}`,
  });
  const call = async (method: "GET" | "POST", who = "kid", film = FILM) =>
    (await app.inject({ method, url: `/api/v1/title-notes/${film}`, headers: headers(who, who === "admin") })).json();
  const settled = () => vi.waitFor(async () => {
    const now = await call("GET");
    expect(now.state).not.toBe("writing");
    return now;
  }, { timeout: 5000, interval: 5 });
  return { app, call, settled, serverDir };
}

describe("notes about a film", () => {
  it("are written when anyone in the house asks, kept for everyone, and rest on the article", async () => {
    const world = new FakeWorld();
    const { call, settled, serverDir } = await start(world);
    expect(await call("GET")).toEqual({ state: "ready", notice: [], cameFrom: [], ledTo: [] });
    expect(world.sent).toEqual([]);

    // Two people at once pay once.
    await Promise.all([call("POST", "kid"), call("POST", "admin")]);
    const notes = await settled();
    expect(notes).toMatchObject({
      state: "ok",
      why: "A patient film about being alone.",
      source: { name: "Wikipedia", url: "https://en.wikipedia.org/wiki/The_Keeper_(1960_film)" },
    });
    // What the article doesn't back up is gone, and so is the sequel.
    expect(notes.notice.map((note: { heading: string }) => note.heading)).toEqual(["Only strings", "Low lamps", "Its colour"]);
    expect(notes.cameFrom).toMatchObject([{ reason: "Its corridors.", result: { title: "Night Harbour", tmdbId: EARLIER } }]);
    expect(notes.ledTo.map((film: { result: { title: string } }) => film.result.title)).toEqual(["The Second Lamp"]);
    expect(JSON.stringify(notes)).not.toContain("evidence");

    const again = await start(world, { dir: serverDir });
    expect((await again.call("POST", "admin")).why).toBe("A patient film about being alone.");
    expect(world.sent).toHaveLength(1);
  });

  it("sends Claude the article without its plot, and nothing else", async () => {
    const world = new FakeWorld();
    const { call, settled } = await start(world);
    await call("POST");
    await settled();
    const sent = JSON.parse(world.sent[0]!.messages[0].content);
    expect(Object.keys(sent)).toEqual(["title", "article"]);
    expect(sent.title).toBe("The Keeper (1960 film)");
    expect(sent.article).toContain(SCORE);
    expect(sent.article).not.toContain("dead all along");
  });

  it("show each piece once it is finished and checked", async () => {
    const world = new FakeWorld();
    let release!: () => void;
    const text = JSON.stringify(world.answer);
    world.stream = { gate: new Promise((resolve) => { release = resolve; }), before: text.indexOf("Low lamps") + 4 };
    const { call, settled } = await start(world);
    expect((await call("POST")).state).toBe("writing");
    const part = await vi.waitFor(async () => {
      const now = await call("GET", "admin");
      expect(now.why).toBeDefined();
      return now;
    }, { timeout: 5000, interval: 5 });
    expect(part).toMatchObject({ state: "writing", notice: [{ heading: "Only strings", text: "Listen to the score." }], cameFrom: [], ledTo: [] });
    release();
    expect((await settled()).state).toBe("ok");
  });

  it("say so, and cost nothing, when too little is written about the film", async () => {
    const world = new FakeWorld();
    world.article = "The Keeper is a film.";
    const { call, settled } = await start(world);
    await call("POST");
    expect((await settled()).state).toBe("unsourced");
    expect(world.sent).toEqual([]);
  });

  it("aren't shown when Claude stopped early or the article backs up too little, and don't cost twice", async () => {
    const world = new FakeWorld();
    world.stream = { stop_reason: "max_tokens" };
    const { call, settled } = await start(world);
    await call("POST");
    expect((await settled()).state).toBe("unavailable");
    await call("POST");
    expect((await settled()).state).toBe("unavailable");
    expect(world.sent).toHaveLength(1);
  });

  it("can be asked for again after Wikipedia was unreachable, which costs nothing", async () => {
    const world = new FakeWorld();
    world.wikipediaDown = true;
    const { call, settled } = await start(world);
    await call("POST");
    expect((await settled()).state).toBe("unavailable");
    expect(world.sent).toEqual([]);
    world.wikipediaDown = false;
    await call("POST");
    expect((await settled()).state).toBe("ok");
  });

  it("look for the films again when they couldn't be looked up, without paying again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = new FakeWorld();
    world.radarrDown = true;
    const { call, settled } = await start(world);
    await call("POST");
    expect(await settled()).toMatchObject({ state: "ok", why: "A patient film about being alone.", cameFrom: [] });
    world.radarrDown = false;
    // Whoever is looking keeps what they have for a minute.
    vi.setSystemTime(Date.now() + 61_000);
    expect((await call("GET")).state).toBe("ready");
    await call("POST");
    const now = await settled();
    expect(now.cameFrom).toHaveLength(1);
    expect(world.sent).toHaveLength(1);
  });

  it("are neither offered nor written when Claude is off, and stop at the household's limit", async () => {
    const world = new FakeWorld();
    const off = await start(world, { off: true });
    expect((await off.call("GET")).state).toBe("off");
    expect((await off.call("POST")).state).toBe("off");
    const limited = await start(world, { monthlyLimitCents: 5 });
    await limited.call("POST");
    expect((await limited.settled()).state).toBe("limit");
    expect(world.sent).toEqual([]);
  });

  it("need a sign-in and a real film", async () => {
    const { app, call } = await start(new FakeWorld());
    expect((await app.inject({ method: "POST", url: `/api/v1/title-notes/${FILM}` })).statusCode).toBe(401);
    expect((await call("POST", "kid", 12345)).error.code).toBe("movie_not_found");
  });
});

describe("what the notes rest on", () => {
  it("ignores accents, case and punctuation in the words copied, but not other words", () => {
    const draft = (evidence: string) => supported(readNotes({ why: { text: "T", evidence }, notice: [], films: [] }), "Lang’s café scene — shot in 1926 — ran long.").why;
    expect(draft("Lang's cafe scene, shot in 1926")).not.toBeNull();
    expect(draft("Lang's cafe scene, shot in 1927")).toBeNull();
    expect(draft("cafe scene")).toBeNull();
  });

  it("leaves out every part of the plot, and puts how it was made and its influence first", () => {
    const text = readable("Lead.\n\n== Plot ==\nSecret.\n\n=== Act two ===\nSecret two.\n\n== Reception ==\nLiked.\n\n== Themes ==\nTime.\n\n=== Ending ===\nSecret three.\n\n== Legacy ==\nCopied.\n\n== Release ==\nMay.");
    expect(text).toBe("Lead.\n\n## Themes\nTime.\n\n## Legacy\nCopied.\n\n## Reception\nLiked.");
  });

  it("stays within its length without cutting a sentence", () => {
    const text = readable(`Lead.\n\n== Production ==\n${"One whole sentence here. ".repeat(3000)}`);
    expect(text.length).toBeLessThanOrEqual(18_000);
    expect(text.endsWith("One whole sentence here.")).toBe(true);
  });

  it.each([
    ['{"a":{"t":"x"},"b":[{"t":"y"},{"t":"z', { a: { t: "x" }, b: [{ t: "y" }] }],
    ['{"a":{"t":"a } and \\" ]"},"b":[', { a: { t: 'a } and " ]' } }],
    ['{"a":{"t":"unfini', null],
    ["", null],
  ])("reads the finished part of %s", (text, part) => expect(finishedPart(text)).toEqual(part));
});
