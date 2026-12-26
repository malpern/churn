import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { genreWeights, tasteSignals } from "../src/recommendations.js";
import { clearRecommendationCache } from "../src/routes/recommendations.js";
import { buildServer } from "../src/server.js";
import { createYourRatingStore, type RatedTitle } from "../src/your-ratings.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
beforeEach(() => {
  clearMetadataCache();
  clearRecommendationCache();
});
afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

function temporary(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-your-ratings-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const yojimbo: RatedTitle = { kind: "movie", tmdbId: 11878, title: "Yojimbo", year: 1961, genres: ["Western"] };
const YOJIMBO = "/your-ratings/movie/11878";

describe("the store", () => {
  it("keeps each person's ratings apart, and after a restart", async () => {
    const stateDir = temporary();
    const store = createYourRatingStore({ stateDir });
    await store.rate("ada", yojimbo, "loved");
    await store.rate("ada", yojimbo, "liked");
    await store.rate("ben", yojimbo, "disliked");
    const again = createYourRatingStore({ stateDir });
    expect(again.list("ada")).toMatchObject([{ tmdbId: 11878, verdict: "liked" }]);
    expect(again.list("ben")).toMatchObject([{ tmdbId: 11878, verdict: "disliked" }]);
    expect(again.list("cy")).toEqual([]);
    expect(statSync(path.join(stateDir, "your-ratings.json")).mode & 0o777).toBe(0o600);
  });

  it("remembers that someone was asked, without losing an answer", async () => {
    const store = createYourRatingStore({ stateDir: temporary() });
    await store.asked("ada", yojimbo);
    expect(store.list("ada")).toHaveLength(1);
    expect(store.list("ada")[0]).not.toHaveProperty("verdict");
    await store.rate("ada", yojimbo, "loved");
    await store.asked("ada", yojimbo);
    expect(store.list("ada")).toMatchObject([{ verdict: "loved" }]);
    await store.clear("ada", "movie", 11878);
    expect(store.list("ada")).toHaveLength(1);
    expect(store.list("ada")[0]).not.toHaveProperty("verdict");
  });

  it("tells a movie from a show with the same number", async () => {
    const store = createYourRatingStore({ stateDir: temporary() });
    await store.rate("ada", yojimbo, "loved");
    await store.rate("ada", { ...yojimbo, kind: "show", title: "A show" }, "disliked");
    expect(store.list("ada")).toHaveLength(2);
  });

  it("keeps every rating when several arrive at once", async () => {
    const stateDir = temporary();
    const store = createYourRatingStore({ stateDir });
    await Promise.all([1, 2, 3, 4, 5].map((tmdbId) => store.rate(`person ${tmdbId % 2}`, { ...yojimbo, tmdbId }, "liked")));
    const again = createYourRatingStore({ stateDir });
    expect(again.list("person 0")).toHaveLength(2);
    expect(again.list("person 1")).toHaveLength(3);
  });

  it("says so when a rating couldn't be saved, and doesn't pretend it was", async () => {
    const blocked = path.join(temporary(), "a-file");
    writeFileSync(blocked, "");
    const store = createYourRatingStore({ stateDir: blocked });
    await expect(store.rate("ada", yojimbo, "loved")).rejects.toThrow();
    expect(store.list("ada")).toEqual([]);
  });

  it("starts empty from a damaged file", () => {
    const stateDir = temporary();
    writeFileSync(path.join(stateDir, "your-ratings.json"), "{");
    const onWarning = vi.fn();
    expect(createYourRatingStore({ stateDir, onWarning }).list("ada")).toEqual([]);
    expect(onWarning).toHaveBeenCalledOnce();
  });
});

describe("what a rating is worth", () => {
  const watched = { Type: "Movie", Genres: ["Western"], ProviderIds: { Tmdb: "11878" }, UserData: { Played: true, PlayCount: 4 } };
  const weight = (verdict?: "disliked" | "liked" | "loved") =>
    genreWeights(tasteSignals([watched], verdict ? [{ ...yojimbo, verdict, at: "" }] : [])).get("western");

  it("replaces what watching it would have counted for, once", () => {
    expect(weight("loved")).toBe(6);
    expect(weight("liked")).toBe(5);
    expect(weight()).toBe(5);
    expect(weight("disliked")).toBe(-1);
  });

  it("doesn't let one bad movie bury a genre", () => {
    const other = { ...watched, ProviderIds: { Tmdb: "1" }, UserData: { Played: true } };
    expect(genreWeights(tasteSignals([watched, other], [{ ...yojimbo, verdict: "disliked", at: "" }])).get("western")).toBe(2);
  });

  it("counts shows, and movies that have left the library, but not being asked", () => {
    const signals = tasteSignals([], [
      { ...yojimbo, verdict: "loved", at: "" },
      { ...yojimbo, kind: "show", genres: ["Drama"], verdict: "loved", at: "" },
      { ...yojimbo, tmdbId: 2, genres: ["Comedy"], at: "" },
    ]);
    expect(Object.fromEntries(genreWeights(signals))).toEqual({ western: 6, drama: 6 });
  });
});

/** Radarr, Jellyfin and Radarr's metadata, existing only in the test. */
function world(options: { jellyfin?: boolean } = {}) {
  const suggestion = (tmdbId: number, title: string, genres: string[], value: number) =>
    ({ tmdbId, title, year: 1960, genres, ratings: { tmdb: { value, votes: 100 } } });
  const known = new Map([[21, suggestion(21, "Sanjuro", ["Western"], 5)], [22, suggestion(22, "Dull Again", ["Drama"], 9)]]);
  const leadsTo: Record<string, number[]> = { "11878": [21], "50": [22, 21] };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${url.host}${url.pathname}`;
    if (url.host === "api.radarr.video") {
      const id = url.pathname.split("/").pop()!;
      return Response.json({ TmdbId: Number(id), Recommendations: (leadsTo[id] ?? []).map((TmdbId) => ({ TmdbId })) });
    }
    if (url.host === "jellyfin.test:8096") {
      if (options.jellyfin === false) return new Response("", { status: 500 });
      return Response.json(url.pathname.endsWith("/Views") ? { Items: [{ Id: "movies", CollectionType: "movies" }] } : { Items: [] });
    }
    switch (key) {
      case "radarr.test:7878/api/v3/importlist/movie":
        return Response.json([known.get(22), suggestion(30, "Neither", ["Comedy"], 7), suggestion(11878, "Yojimbo", ["Western"], 9)]);
      case "radarr.test:7878/api/v3/movie": return Response.json([]);
      case "radarr.test:7878/api/v3/exclusions/paged": return Response.json({ totalRecords: 0, records: [] });
      case "radarr.test:7878/api/v3/movie/lookup/tmdb": return Response.json(known.get(Number(url.searchParams.get("tmdbId"))));
    }
    throw new TypeError(`Nothing may reach ${key}`);
  }));
}

async function start() {
  const serverDir = temporary();
  const app = await buildServer({
    host: "127.0.0.1", port: 4000, serverDir, frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500, releaseTimeoutMs: 500, searchTimeoutMs: 500, sessionTtlMs: 3_600_000,
    stateDir: path.join(serverDir, "state"), cookieSecure: "auto",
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
  const as = (id: string) => ({
    authorization: `Bearer ${app.sessionStore.create({ id, name: id, isAdmin: false }, "jellyfin-token", {
      kind: "device", deviceId: `${id}-tv`, deviceName: "Apple TV", deviceKind: "tv",
    }).cookieValue}`,
  });
  const people = { ada: as("ada"), ben: as("ben") };
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, who: keyof typeof people = "ada") =>
    app.inject({ method, url: `/api/v1${url}`, headers: people[who], ...(payload ? { payload } : {}) });
  return { app, call, stateFile: path.join(serverDir, "state", "your-ratings.json") };
}

describe("the routes", () => {
  it("rates, changes, takes back and never asks twice, from a TV", async () => {
    world();
    const { app, call } = await start();
    const title = { title: "Yojimbo", year: 1961, genres: ["Western"] };
    expect((await call("GET", "/your-ratings")).json()).toEqual({ ratings: [] });
    expect((await call("POST", `${YOJIMBO}/asked`, title)).json()).toEqual({ ratings: [{ kind: "movie", tmdbId: 11878 }] });
    expect((await call("PUT", YOJIMBO, { ...title, verdict: "loved" })).json().ratings).toEqual([{ kind: "movie", tmdbId: 11878, verdict: "loved" }]);
    expect((await call("GET", "/your-ratings", undefined, "ben")).json()).toEqual({ ratings: [] });
    expect((await call("DELETE", YOJIMBO)).json()).toEqual({ ratings: [{ kind: "movie", tmdbId: 11878 }] });
    expect((await app.inject({ method: "GET", url: "/api/v1/your-ratings" })).statusCode).toBe(401);
  });

  it("refuses what isn't a rating", async () => {
    world();
    const { call } = await start();
    expect((await call("PUT", YOJIMBO, { title: "Yojimbo", verdict: "five stars" })).statusCode).toBe(400);
    expect((await call("PUT", YOJIMBO, { verdict: "loved" })).statusCode).toBe(400);
    expect((await call("PUT", "/your-ratings/movie/0", { title: "Yojimbo", verdict: "loved" })).statusCode).toBe(400);
    expect((await call("PUT", "/your-ratings/episode/1", { title: "Yojimbo", verdict: "loved" })).statusCode).toBe(404);
    expect((await call("GET", "/your-ratings")).json()).toEqual({ ratings: [] });
  });

  const recommended = async (call: Awaited<ReturnType<typeof start>>["call"], who: "ada" | "ben" = "ada") => {
    const answer = (await call("GET", "/recommendations/movies", undefined, who)).json();
    return { titles: answer.results.map((result: { title: string }) => result.title), because: answer.because };
  };

  it("suggests more like a movie someone loved, says why, and only to them", async () => {
    world();
    const { call } = await start();
    await call("PUT", YOJIMBO, { title: "Yojimbo", genres: ["Western"], verdict: "loved" });
    expect(await recommended(call)).toEqual({ titles: ["Sanjuro", "Dull Again", "Neither"], because: [{ tmdbId: 21, title: "Yojimbo" }] });
    expect(await recommended(call, "ben")).toEqual({ titles: ["Dull Again", "Yojimbo", "Neither"], because: [] });
  });

  it("holds back what a disliked movie led to, without hiding it or adding any", async () => {
    world();
    const { call } = await start();
    await call("PUT", "/your-ratings/movie/50", { title: "Dull", genres: ["Drama"], verdict: "disliked" });
    expect(await recommended(call)).toEqual({ titles: ["Yojimbo", "Neither", "Dull Again"], because: [] });
  });

  it("goes by the rating when a movie was given a heart before", async () => {
    world();
    const { call } = await start();
    await call("PUT", "/recommendations/favorites/11878", { title: "Yojimbo", genres: ["Western"] });
    expect((await recommended(call)).because).toEqual([{ tmdbId: 21, title: "Yojimbo" }]);
    await call("PUT", YOJIMBO, { title: "Yojimbo", genres: ["Western"], verdict: "disliked" });
    expect(await recommended(call)).toEqual({ titles: ["Dull Again", "Neither"], because: [] });
  });

  it("still counts ratings when Jellyfin doesn't answer", async () => {
    world({ jellyfin: false });
    const { call } = await start();
    await call("PUT", "/your-ratings/show/7", { title: "A comedy", genres: ["Comedy"], verdict: "loved" });
    expect((await recommended(call)).titles[0]).toBe("Neither");
  });

  it("keeps no more on disk than the title and the verdict", async () => {
    world();
    const { call, stateFile } = await start();
    await call("PUT", YOJIMBO, { title: "Yojimbo", genres: ["Western"], verdict: "loved", extra: "x" });
    expect(Object.keys(JSON.parse(readFileSync(stateFile, "utf8")).users.ada[0]).sort()).toEqual(["at", "genres", "kind", "title", "tmdbId", "verdict"]);
  });
});
