import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { createConnectionStore, MICROS } from "../src/connections.js";
import { createFilmIdeas } from "../src/film-ideas.js";
import { clearWatched } from "../src/household-watched.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { buildServer } from "../src/server.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
const KEY = "mdblist-secret-key";
const CLAUDE_KEY = "claude-secret-key";
const FILM = 666277;

beforeEach(() => {
  clearMetadataCache();
  clearWatched();
});
afterEach(() => {
  contract.assertClean();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const film = (TmdbId: number, Title: string, Year: number, more: object = {}) => ({ TmdbId, Title, Year, ...more });

/** Every outside service, existing only in the test. Nothing else is reachable. */
class FakeWorld {
  asked: string[] = [];
  watched = true;
  stillAdmin = true;
  mdblist: () => Response = () => Response.json({
    ratings: [
      { source: "tomatoes", value: 96, score: 96, votes: 250, url: "/m/past_lives" },
      { source: "popcorn", value: 71, score: 71, votes: 1000, url: "/m/past_lives" },
      { source: "metacritic", value: 94, score: 94, votes: 50, url: "/past-lives" },
      { source: "imdb", value: 7.8, score: 78, votes: 9, url: "5000" },
    ],
    reviews: [
      { author: "Critic One", content: "A quiet film which stays with you for days.", provider_id: 3 },
      { author: "someone_on_trakt", content: "I liked it a lot and so did my friends.", provider_id: 1 },
    ],
  });
  code: Array<Record<string, unknown>> = [];
  claudeStatus = 200;
  claude: Record<string, unknown> = {};
  claudeRequests: Array<Record<string, any>> = [];
  ideas = [
    { title: "Brief Encounter", year: 1945, reason: "Two people who can’t have the life they imagine." },
    { title: "Past Lives Again", year: 2025, reason: "The sequel, which should be left out." },
    { title: "A Film Nobody Made", year: 1999, reason: "Not real." },
  ];
  films = new Map([
    film(FILM, "Past Lives", 2023, {
      MovieRatings: { RottenTomatoes: { Value: 95 }, Metacritic: { Value: 93 } },
      Collection: { TmdbId: 9, Name: "Past Lives Collection" },
    }),
    film(851, "Brief Encounter", 1945),
    film(777, "Past Lives Again", 2025),
    film(5, "Unrated", 2020, { MovieRatings: { RottenTomatoes: { Value: 0 }, Metacritic: null } }),
  ].map((entry) => [entry.TmdbId, entry]));

  install(): this {
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => this.answer(input, init)));
    return this;
  }

  count(part: string): number {
    return this.asked.filter((address) => address.includes(part)).length;
  }

  private async answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input));
    this.asked.push(url.href);
    switch (url.host) {
      case "jellyfin.test:8096":
        if (url.pathname === "/Users") {
          return Response.json([{ Id: "admin", Name: "Ada", Policy: { IsAdministrator: this.stillAdmin } }]);
        }
        return Response.json({ Items: this.watched ? [{ Id: "m1" }] : [], TotalRecordCount: this.watched ? 1 : 0 });
      case "api.radarr.video": {
        if (url.pathname.includes("/collection/")) {
          return Response.json({ TmdbId: 9, Name: "Past Lives Collection", Parts: [this.films.get(FILM), this.films.get(777)] });
        }
        const found = this.films.get(Number(url.pathname.split("/").pop()));
        return found ? Response.json(found) : new Response("", { status: 404 });
      }
      case "radarr.test:7878": {
        if (url.pathname !== "/api/v3/movie/lookup") return Response.json([]);
        const term = url.searchParams.get("term")!;
        return Response.json([...this.films.values()].filter((entry) => term.startsWith(entry.Title))
          .map((entry) => ({ tmdbId: entry.TmdbId, title: entry.Title, year: entry.Year })));
      }
      case "www.wikidata.org":
        if (url.searchParams.get("list") === "search") {
          return Response.json({ query: { search: url.searchParams.get("srsearch")!.endsWith(`=${FILM}`) ? [{ title: "Q1" }] : [] } });
        }
        return Response.json({ entities: { Q1: {
          sitelinks: { enwiki: { title: "Past Lives (film)" } },
          claims: { P1258: [{ mainsnak: { datavalue: { value: "m/past_lives" } } }] },
        } } });
      case "en.wikipedia.org":
        return Response.json({ query: { pages: [{ revisions: [{ slots: { main: { content:
          `==Reception==\nSam Reed wrote, "This is a warm and patient film about time."<ref>{{cite web|last=Reed|first=Sam|url=https://daily.test/r|work=The Daily Test}}</ref>\n`,
        } } }] }] } });
      case "api.mdblist.com":
        expect(init?.redirect).toBe("error");
        if (url.pathname === "/oauth/device-authorization/") {
          return Response.json({ device_code: "very-secret", user_code: "ABCD", interval: 5, expires_in: 300,
            verification_uri_complete: "https://mdblist.com/oauth/device/?code=ABCD" });
        }
        if (url.pathname === "/oauth/token/") return Response.json(this.code.shift() ?? { error: "authorization_pending" });
        if (![url.searchParams.get("apikey"), new Headers(init?.headers).get("authorization")].some((given) => given === KEY || given === "Bearer pass")) {
          return Response.json({ error: "Invalid API key" }, { status: 401 });
        }
        return url.pathname === "/user" ? Response.json({ username: "ada" }) : this.mdblist();
      case "api.anthropic.com": {
        const headers = new Headers(init?.headers);
        // The library may send a key either way.
        if (headers.get("x-api-key") !== CLAUDE_KEY && headers.get("authorization") !== `Bearer ${CLAUDE_KEY}`) {
          return Response.json({ type: "error", error: { type: "authentication_error", message: "no" } }, { status: 401 });
        }
        if (url.pathname.startsWith("/v1/models/")) return Response.json({ id: url.pathname.split("/").pop(), type: "model" });
        const body = JSON.parse(String(init?.body));
        this.claudeRequests.push(body);
        if (this.claudeStatus !== 200) {
          return Response.json({ type: "error", error: { type: "api_error", message: "no" } }, { status: this.claudeStatus });
        }
        return Response.json({
          id: "msg", type: "message", role: "assistant", model: body.model, stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ films: this.ideas }) }],
          usage: { input_tokens: 500, output_tokens: 1000 }, ...this.claude,
        });
      }
    }
    throw new TypeError(`Nothing may reach ${url.host}`);
  }
}

async function start(world: FakeWorld, options: { clientId?: string; dir?: string } = {}) {
  world.install();
  const serverDir = options.dir ?? mkdtempSync(path.join(tmpdir(), "churn-connections-"));
  if (!options.dir) onTestFinished(() => rmSync(serverDir, { recursive: true, force: true }));
  const config = {
    host: "127.0.0.1", port: 4000, serverDir, frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500, releaseTimeoutMs: 500, searchTimeoutMs: 500, sessionTtlMs: 3_600_000,
    stateDir: path.join(serverDir, "state"), cookieSecure: "auto",
    ...(options.clientId ? { mdblistClientId: options.clientId } : {}),
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878", apiKey: "key" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" }, prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
  } as unknown as AppConfig;
  const app = await buildServer(config, { onResponse: contract.check });
  onTestFinished(() => app.close());
  const device = (id: string, isAdmin: boolean, deviceKind?: "tv" | "phone" | "computer") => ({
    authorization: `Bearer ${app.sessionStore.create({ id, name: "Ada", isAdmin }, "jellyfin-token", {
      kind: "device", deviceId: `${id}-${deviceKind}`, deviceName: "Device", ...(deviceKind ? { deviceKind } : {}),
    }).cookieValue}`,
  });
  const admin = { cookie: `churn_session=${app.sessionStore.create({ id: "admin", name: "Ada", isAdmin: true }, "jellyfin-token").cookieValue}` };
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, headers: Record<string, string> = admin) =>
    app.inject({ method, url: `/api/v1${url}`, headers, ...(payload ? { payload } : {}) });
  const connection = async (id: string) =>
    (await call("GET", "/settings/connections")).json().connections.find((entry: { id: string }) => entry.id === id);
  const turnOnClaude = async (monthlyLimitCents = 500) => {
    expect((await call("PUT", "/settings/connections/claude", { apiKey: CLAUDE_KEY })).statusCode).toBe(200);
    expect((await call("PUT", "/settings/connections/claude/options", { enabled: true, monthlyLimitCents })).statusCode).toBe(200);
  };
  return { app, call, device, connection, turnOnClaude, serverDir, stateFile: path.join(serverDir, "state", "connections.json") };
}

/** Only the suggestions, with Claude switched on and the search for a film in the test's hands. */
async function alone(monthlyLimitCents = 500) {
  vi.useFakeTimers({ toFake: ["Date"] });
  const world = new FakeWorld().install();
  const stateDir = mkdtempSync(path.join(tmpdir(), "churn-ideas-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createConnectionStore({ stateDir });
  await store.connectClaude(CLAUDE_KEY, "Ada");
  await store.setClaudeOptions({ enabled: true, monthlyLimitCents });
  const find = vi.fn<(idea: { title: string }) => Promise<number | null>>();
  return { store, find, ideas: createFilmIdeas({ stateDir, connections: store }), asked: () => world.claudeRequests.length };
}

describe("ratings", () => {
  it("shows the critics' score and reviews with nothing connected", async () => {
    const world = new FakeWorld();
    const { call } = await start(world);
    expect((await call("GET", `/ratings/movie/${FILM}`)).json()).toEqual({
      critics: { score: 95, fresh: true },
      metacritic: 93,
      rottenTomatoesUrl: "https://www.rottentomatoes.com/m/past_lives",
      reviews: [{ text: "This is a warm and patient film about time.", author: "Sam Reed", publication: "The Daily Test", url: "https://daily.test/r" }],
      sources: [{ name: "Wikipedia", url: "https://en.wikipedia.org/wiki/Past_Lives_(film)" }],
    });
    expect(world.count("mdblist")).toBe(0);
  });

  it("adds the audience and more critics from MDBList, and says who liked it more", async () => {
    const { call } = await start(new FakeWorld());
    await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    const ratings = (await call("GET", `/ratings/movie/${FILM}`)).json();
    expect(ratings).toMatchObject({
      critics: { score: 96, fresh: true, count: 250 },
      audience: { score: 71, fresh: true, count: 1000 },
      split: "critics",
    });
    expect(ratings.reviews.map((review: { author: string }) => review.author)).toEqual(["Sam Reed", "Critic One"]);
    expect(ratings.reviews[1].url).toBe("https://www.rottentomatoes.com/m/past_lives/reviews");
    expect(ratings.sources.map((source: { name: string }) => source.name)).toContain("MDBList");
  });

  it.each([[80, 61, undefined], [80, 60, "critics"], [40, 60, "audience"], [59.6, 60, undefined]])(
    "compares %d with %d", async (critics, audience, split) => {
      const world = new FakeWorld();
      world.mdblist = () => Response.json({ ratings: [{ source: "tomatoes", score: critics }, { source: "popcorn", score: audience }] });
      const { call } = await start(world);
      await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
      const ratings = (await call("GET", `/ratings/movie/${FILM}`)).json();
      expect(ratings.split).toBe(split);
      expect(ratings.critics.fresh).toBe(ratings.critics.score >= 60);
    });

  it("leaves out a score nobody gave", async () => {
    const world = new FakeWorld();
    world.mdblist = () => Response.json({ ratings: [{ source: "tomatoes", score: null }, { source: "popcorn", score: 0, votes: 0 }] });
    const { call } = await start(world);
    await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    const ratings = (await call("GET", "/ratings/movie/5")).json();
    expect(ratings).not.toHaveProperty("critics");
    expect(ratings).not.toHaveProperty("audience");
  });

  it("asks each service once however often a page is opened", async () => {
    const world = new FakeWorld();
    const { call } = await start(world);
    await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    await Promise.all([1, 2, 3].map(() => call("GET", `/ratings/movie/${FILM}`)));
    await call("GET", `/ratings/movie/${FILM}`);
    expect(world.count("/tmdb/movie/")).toBe(1);
    expect(world.count("en.wikipedia.org")).toBe(1);
  });

  it("carries on without MDBList when it refuses, says so in settings, and stops asking", async () => {
    const world = new FakeWorld();
    const { call, connection } = await start(world);
    await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    world.mdblist = () => Response.json({ error: "Invalid API key" }, { status: 401 });
    expect((await call("GET", `/ratings/movie/${FILM}`)).json().critics.score).toBe(95);
    expect((await connection("mdblist")).state).toBe("refused");
    await call("GET", "/ratings/movie/5");
    expect(world.count("/tmdb/movie/")).toBe(1);
  });

  it("doesn't call a spent allowance a refusal", async () => {
    const world = new FakeWorld();
    const { call, connection } = await start(world);
    await call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    world.mdblist = () => Response.json({ error: "Daily API limit exceeded!" }, { status: 429 });
    await call("GET", `/ratings/movie/${FILM}`);
    await call("GET", "/ratings/movie/5");
    expect((await connection("mdblist")).state).toBe("connected");
    expect(world.count("/tmdb/movie/")).toBe(1);
  });

  it("needs a sign-in and a real title", async () => {
    const { call } = await start(new FakeWorld());
    expect((await call("GET", `/ratings/movie/${FILM}`, undefined, {})).statusCode).toBe(401);
    expect((await call("GET", "/ratings/movie/no")).statusCode).toBe(400);
    expect((await call("GET", "/ratings/person/5")).statusCode).toBe(404);
  });
});

describe("connections", () => {
  it("can be changed by an administrator's phone or computer, never a TV, an old pairing or anyone else", async () => {
    const world = new FakeWorld();
    const { call, device } = await start(world);
    const status = async (headers: Record<string, string>) => (await call("GET", "/settings/connections", undefined, headers)).statusCode;
    expect(await status(device("admin", true, "phone"))).toBe(200);
    expect(await status(device("admin", true, "computer"))).toBe(200);
    for (const headers of [device("admin", true, "tv"), device("admin", true), device("kid", false, "phone")]) {
      expect(await status(headers)).toBe(403);
      expect((await call("PUT", "/settings/connections/mdblist", { apiKey: KEY }, headers)).statusCode).toBe(403);
      expect((await call("DELETE", "/settings/connections/mdblist", undefined, headers)).statusCode).toBe(403);
      expect((await call("PUT", "/settings/connections/claude/options", { enabled: true, monthlyLimitCents: 500 }, headers)).statusCode).toBe(403);
      expect((await call("POST", "/settings/connections/mdblist/quiet", undefined, headers)).statusCode).toBe(403);
      expect((await call("POST", "/settings/connections/mdblist/code", undefined, headers)).statusCode).toBe(403);
    }
    // Someone who has stopped being an administrator since pairing.
    world.stillAdmin = false;
    expect(await status(device("admin", true, "phone"))).toBe(403);
  });

  it("never sends a key back, and keeps it in a private file", async () => {
    const { call, turnOnClaude, stateFile } = await start(new FakeWorld());
    const connected = await call("PUT", "/settings/connections/mdblist", { apiKey: ` ${KEY} ` });
    await turnOnClaude();
    const listed = await call("GET", "/settings/connections");
    for (const { body } of [connected, listed]) {
      expect(body).not.toContain(KEY);
      expect(body).not.toContain(CLAUDE_KEY);
    }
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).mdblist.credential).toEqual({ apiKey: KEY });
  });

  it("saves nothing a service refused", async () => {
    const { call, connection } = await start(new FakeWorld());
    for (const id of ["mdblist", "claude"]) {
      const refused = await call("PUT", `/settings/connections/${id}`, { apiKey: "a-wrong-key" });
      expect([refused.statusCode, refused.json().error.code]).toEqual([400, "invalid_key"]);
      expect((await connection(id)).state).toBe("off");
    }
    expect((await call("PUT", "/settings/connections/mdblist", { apiKey: "two words" })).statusCode).toBe(400);
    expect((await call("PUT", "/settings/connections/nothing", { apiKey: KEY })).statusCode).toBe(404);
    expect((await call("PUT", "/settings/connections/home-assistant", { apiKey: KEY })).statusCode).toBe(404);
  });

  it("is mentioned only once something has been watched, until connected or told not to", async () => {
    const world = new FakeWorld();
    world.watched = false;
    const first = await start(world);
    expect((await first.connection("mdblist")).suggest).toBe(false);
    clearWatched();
    world.watched = true;
    expect((await first.connection("mdblist")).suggest).toBe(true);
    expect((await first.connection("home-assistant")).suggest).toBe(false);

    await first.call("POST", "/settings/connections/claude/quiet");
    expect((await first.connection("claude")).suggest).toBe(false);
    await first.call("PUT", "/settings/connections/mdblist", { apiKey: KEY });
    expect((await first.connection("mdblist")).suggest).toBe(false);
    await first.call("DELETE", "/settings/connections/mdblist");
    expect(await first.connection("mdblist")).toMatchObject({ state: "off", suggest: false });

    const again = await start(world, { dir: first.serverDir });
    expect((await again.connection("claude")).suggest).toBe(false);
  });

  it("signs in to MDBList with a code, asking no faster than allowed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = new FakeWorld();
    const { call, connection } = await start(world, { clientId: "churn" });
    expect((await connection("mdblist")).methods).toEqual(["code", "key"]);
    const started = await call("POST", "/settings/connections/mdblist/code");
    expect(started.json()).toMatchObject({ code: "ABCD", url: "https://mdblist.com/oauth/device/?code=ABCD", expiresInSeconds: 300 });
    expect(started.body).not.toContain("very-secret");
    const poll = async () => (await call("GET", `/settings/connections/mdblist/code/${started.json().id}`)).json().state;
    expect(await poll()).toBe("waiting");
    expect(world.count("/oauth/token/")).toBe(0);

    world.code = [{ error: "slow_down" }, { access_token: "pass", refresh_token: "again", expires_in: 2_592_000 }];
    vi.setSystemTime(Date.now() + 5000);
    expect(await poll()).toBe("waiting");
    vi.setSystemTime(Date.now() + 9000);
    expect(await poll()).toBe("waiting");
    expect(world.count("/oauth/token/")).toBe(1);
    vi.setSystemTime(Date.now() + 1000);
    expect(await poll()).toBe("connected");
    expect(await poll()).toBe("connected");
    expect((await call("GET", `/ratings/movie/${FILM}`)).json().audience.score).toBe(71);
  });

  it("renews a sign-in once before it ends", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const world = new FakeWorld();
    const { call, stateFile } = await start(world, { clientId: "churn" });
    const { id } = (await call("POST", "/settings/connections/mdblist/code")).json();
    world.code = [
      { access_token: "old", refresh_token: "first", expires_in: 3600 },
      { access_token: "pass", refresh_token: "second", expires_in: 2_592_000 },
    ];
    vi.setSystemTime(Date.now() + 5000);
    await call("GET", `/settings/connections/mdblist/code/${id}`);
    await Promise.all([call("GET", `/ratings/movie/${FILM}`), call("GET", "/ratings/movie/5")]);
    expect(world.count("/oauth/token/")).toBe(2);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).mdblist.credential).toMatchObject({ accessToken: "pass", refreshToken: "second" });
  });

  it("offers only a key when churn has no client ID", async () => {
    const { call, connection } = await start(new FakeWorld());
    expect((await connection("mdblist")).methods).toEqual(["key"]);
    expect((await call("POST", "/settings/connections/mdblist/code")).statusCode).toBe(404);
  });

  it("starts with nothing connected when its file is damaged, without quoting it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "churn-connections-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(path.join(dir, "connections.json"), `{"mdblist": ${KEY}`);
    const warnings: string[] = [];
    const store = createConnectionStore({ stateDir: dir, onWarning: (message) => warnings.push(message) });
    expect(store.mdblist()).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(KEY);
  });
});

describe("suggestions from Claude", () => {
  it("stay off with a key until switched on", async () => {
    const world = new FakeWorld();
    const { call, connection } = await start(world);
    expect((await call("POST", `/film-ideas/${FILM}`)).json()).toEqual({ state: "off", ideas: [] });
    await call("PUT", "/settings/connections/claude", { apiKey: CLAUDE_KEY });
    expect((await connection("claude")).ai).toEqual({ enabled: false, monthlyLimitCents: 500, spentCents: 0 });
    expect((await call("GET", `/film-ideas/${FILM}`)).json().state).toBe("off");
    expect((await call("POST", `/film-ideas/${FILM}`)).json().state).toBe("off");
    expect(world.claudeRequests).toEqual([]);
  });

  it("sends only the title and year, drops the series and films that don't exist, and is paid for once", async () => {
    const world = new FakeWorld();
    const { call, connection, turnOnClaude, serverDir } = await start(world);
    await turnOnClaude();
    expect((await call("GET", `/film-ideas/${FILM}`)).json()).toEqual({ state: "ready", ideas: [] });
    expect(world.claudeRequests).toEqual([]);

    const [first, second] = await Promise.all([call("POST", `/film-ideas/${FILM}`), call("POST", `/film-ideas/${FILM}`)]);
    expect(first.json()).toEqual(second.json());
    expect(first.json().state).toBe("ok");
    expect(first.json().ideas).toHaveLength(1);
    expect(first.json().ideas[0]).toMatchObject({ reason: world.ideas[0]!.reason, result: { title: "Brief Encounter", tmdbId: 851, inLibrary: false } });
    expect(world.claudeRequests).toHaveLength(1);
    expect(world.claudeRequests[0]!.messages).toEqual([{ role: "user", content: '{"title":"Past Lives","year":2023}' }]);
    // 500 in at $4 and 1,000 out at $20 a million: 2.2 cents.
    expect((await connection("claude")).ai.spentCents).toBe(3);

    const again = await start(world, { dir: serverDir });
    expect((await again.call("GET", `/film-ideas/${FILM}`)).json().ideas).toHaveLength(1);
    expect(world.claudeRequests).toHaveLength(1);
  });

  it("stops before the monthly limit, even with several asked at once", async () => {
    const world = new FakeWorld();
    const { call, turnOnClaude, stateFile, serverDir } = await start(world);
    await turnOnClaude(100);
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    writeFileSync(stateFile, JSON.stringify({ ...saved, spend: { month: new Date().toISOString().slice(0, 7), micros: 0.8 * MICROS } }));
    const again = await start(world, { dir: serverDir });
    const states = (await Promise.all([FILM, 851].map((id) => again.call("POST", `/film-ideas/${id}`)))).map((answer) => answer.json().state);
    expect(states.sort()).toEqual(["limit", "ok"]);
    expect(world.claudeRequests).toHaveLength(1);
    expect((await call("DELETE", "/settings/connections/claude")).statusCode).toBe(200);
  });

  it("keeps this month's spending when Claude is disconnected, and starts again next month", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "churn-connections-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    let now = new Date("2026-12-31T12:00:00Z");
    const store = createConnectionStore({ stateDir: dir, now: () => now });
    await store.connectClaude(CLAUDE_KEY, "Ada");
    await store.addSpend(1000);
    await store.disconnect("claude");
    await store.connectClaude(CLAUDE_KEY, "Ada");
    expect(store.spent()).toBe(1000);
    now = new Date("2027-01-01T12:00:00Z");
    expect(store.spent()).toBe(0);
  });

  it("uses only a finished answer, and still counts what it cost", async () => {
    const world = new FakeWorld();
    world.claude = { stop_reason: "max_tokens" };
    const { call, connection, turnOnClaude } = await start(world);
    await turnOnClaude();
    expect((await call("POST", `/film-ideas/${FILM}`)).json()).toEqual({ state: "unavailable", ideas: [] });
    expect((await connection("claude")).ai.spentCents).toBe(3);
    // Pressing again doesn't pay again.
    expect((await call("POST", `/film-ideas/${FILM}`)).json().state).toBe("unavailable");
    expect(world.claudeRequests).toHaveLength(1);
  });

  it("looks for the films again without paying again, and gives up on them after a day", async () => {
    const { ideas, find, asked } = await alone();
    const film = { tmdbId: FILM, title: "Past Lives", year: 2023 };
    find.mockRejectedValue(new Error("Radarr is away"));
    expect((await ideas.ask(film, find)).state).toBe("unavailable");
    find.mockResolvedValue(851);
    expect(await ideas.ask(film, find)).toMatchObject({ state: "ok", ideas: [{ tmdbId: 851 }] });
    expect(asked()).toBe(1);

    find.mockResolvedValue(null);
    const other = { tmdbId: 5, title: "Other", year: 2000 };
    await ideas.ask(other, find);
    vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
    await ideas.ask(other, find);
    expect(asked()).toBe(3);
  });

  it("doesn't settle for part of an answer when a film couldn't be looked up", async () => {
    const { ideas, find, asked } = await alone();
    const film = { tmdbId: FILM, title: "Past Lives", year: 2023 };
    find.mockResolvedValue(null).mockResolvedValueOnce(851).mockRejectedValueOnce(new Error("Radarr is away"));
    expect((await ideas.ask(film, find)).ideas).toHaveLength(1);
    expect(ideas.kept(FILM)).toBeUndefined();
    find.mockResolvedValueOnce(851).mockResolvedValueOnce(777);
    expect((await ideas.ask(film, find)).ideas).toHaveLength(2);
    expect(ideas.kept(FILM)).toHaveLength(2);
    expect(asked()).toBe(1);
  });

  it("keeps a paid answer when its cost can't be saved, and still counts it", async () => {
    const { ideas, find, asked, store } = await alone(100);
    vi.spyOn(store, "addSpend").mockRejectedValue(new Error("disk full"));
    // Room for one more answer at its dearest, but not after another that cost 2.2 cents.
    vi.spyOn(store, "spent").mockReturnValue(0.82 * MICROS);
    find.mockResolvedValue(851);
    expect((await ideas.ask({ tmdbId: FILM, title: "Past Lives" }, find)).state).toBe("ok");
    expect(store.addSpend).toHaveBeenCalledTimes(1);
    expect((await ideas.ask({ tmdbId: 5, title: "Other" }, find)).state).toBe("limit");
    expect(asked()).toBe(1);
  });

  it("says when Anthropic refuses the key, and costs nothing", async () => {
    const world = new FakeWorld();
    const { call, connection, turnOnClaude } = await start(world);
    await turnOnClaude();
    world.claudeStatus = 401;
    expect((await call("POST", `/film-ideas/${FILM}`)).json().state).toBe("refused");
    expect(await connection("claude")).toMatchObject({ state: "refused", ai: { spentCents: 0 } });
  });

  it("refuses a limit outside $1 to $100, and options with nothing connected", async () => {
    const { call, turnOnClaude } = await start(new FakeWorld());
    expect((await call("PUT", "/settings/connections/claude/options", { enabled: true, monthlyLimitCents: 500 })).statusCode).toBe(409);
    await turnOnClaude();
    for (const monthlyLimitCents of [0, 99, 10_001, 150.5]) {
      expect((await call("PUT", "/settings/connections/claude/options", { enabled: true, monthlyLimitCents })).statusCode).toBe(400);
    }
  });
});
