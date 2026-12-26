import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import type { JellyfinItem } from "../src/upstream/jellyfin.js";
import { createWatchLaterStore, type SavedTitle } from "../src/watch-later.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

function temporary(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-watch-later-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const arrival = { kind: "movie", id: 329865, title: "Arrival", year: 2016 } as const;

describe("the store", () => {
  it("keeps each person's list apart, newest first, and after a restart", async () => {
    const stateDir = temporary();
    const store = createWatchLaterStore({ stateDir });
    await store.save("ada", arrival);
    await store.save("ada", { ...arrival, id: 2, title: "Heat" });
    await store.save("ada", { ...arrival, title: "Arrival, again" });
    await store.save("ben", { ...arrival, kind: "series", title: "A series" });
    const again = createWatchLaterStore({ stateDir });
    expect(again.list("ada").map((title) => title.title)).toEqual(["Heat", "Arrival"]);
    expect(again.list("ben")).toMatchObject([{ kind: "series", id: 329865 }]);
    expect(again.list("cy")).toEqual([]);
    expect(statSync(path.join(stateDir, "watch-later.json")).mode & 0o777).toBe(0o600);
  });

  it("keeps every title when several arrive at once", async () => {
    const stateDir = temporary();
    const store = createWatchLaterStore({ stateDir });
    await Promise.all([1, 2, 3, 4, 5].map((id) => store.save("ada", { ...arrival, id })));
    expect(createWatchLaterStore({ stateDir }).list("ada")).toHaveLength(5);
  });

  it("doesn't take out a title saved again since it was seen", async () => {
    let time = new Date("2026-01-01T00:00:00Z");
    const store = createWatchLaterStore({ stateDir: temporary(), now: () => time });
    await store.save("ada", arrival);
    const before = store.list("ada");
    await store.remove("ada", "movie", arrival.id);
    time = new Date("2026-01-02T00:00:00Z");
    await store.save("ada", arrival);
    await store.watched("ada", before);
    expect(store.list("ada")).toHaveLength(1);
  });

  it("says so when a title couldn't be saved, and doesn't pretend it was", async () => {
    const blocked = path.join(temporary(), "a-file");
    writeFileSync(blocked, "");
    const store = createWatchLaterStore({ stateDir: blocked });
    await expect(store.save("ada", arrival)).rejects.toThrow();
    expect(store.list("ada")).toEqual([]);
  });

  it("starts empty from a damaged file", () => {
    const stateDir = temporary();
    writeFileSync(path.join(stateDir, "watch-later.json"), "{");
    const onWarning = vi.fn();
    expect(createWatchLaterStore({ stateDir, onWarning }).list("ada")).toEqual([]);
    expect(onWarning).toHaveBeenCalledOnce();
  });
});

const BEFORE = "2001-01-01T00:00:00Z";
const AFTER = "2999-01-01T00:00:00Z";
const movie = (UserData: JellyfinItem["UserData"] = {}): JellyfinItem =>
  ({ Id: "arrival", Name: "Arrival", Type: "Movie", ProviderIds: { Tmdb: "329865" }, ImageTags: { Primary: "tag" }, UserData });
const show: JellyfinItem = { Id: "lost", Name: "Lost", Type: "Series", ProviderIds: { Tvdb: "73739" } };
const episode = (LastPlayedDate: string, SeriesId = "lost"): JellyfinItem =>
  ({ Id: "pilot", Name: "Pilot", Type: "Episode", SeriesId, UserData: { LastPlayedDate } });

/** Jellyfin, existing only in the test. */
interface Home { library?: JellyfinItem[]; begun?: JellyfinItem[]; finished?: JellyfinItem[]; down?: boolean }

async function start(home: Home) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== "jellyfin.test:8096") throw new TypeError(`Nothing may reach ${url.host}${url.pathname}`);
    if (home.down) return new Response("", { status: 500 });
    if (url.pathname.endsWith("/Views")) return Response.json({ Items: [{ Id: "all" }] });
    if (url.pathname.endsWith("/Resume")) return Response.json({ Items: home.begun ?? [] });
    if (url.searchParams.get("Filters") === "IsPlayed") return Response.json({ Items: home.finished ?? [] });
    return Response.json({ Items: home.library ?? [] });
  }));
  const serverDir = temporary();
  const app = await buildServer({
    host: "127.0.0.1", port: 4000, serverDir, frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500, releaseTimeoutMs: 500, searchTimeoutMs: 500, sessionTtlMs: 3_600_000,
    stateDir: path.join(serverDir, "state"), cookieSecure: "auto",
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878" },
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
  const call = (method: "GET" | "PUT" | "DELETE", url = "", payload?: object, who: keyof typeof people = "ada") =>
    app.inject({ method, url: `/api/v1/watch-later${url}`, headers: people[who], ...(payload ? { payload } : {}) });
  const titles = async (who: keyof typeof people = "ada") =>
    (await call("GET", "", undefined, who)).json().items.map((item: { title: string }) => item.title);
  const saved = (): SavedTitle[] =>
    JSON.parse(readFileSync(path.join(serverDir, "state", "watch-later.json"), "utf8")).users.ada;
  return { app, call, titles, saved };
}

const ARRIVAL = "/movie/329865";
const LOST = "/series/73739";

describe("the routes", () => {
  it("saves, lists and removes a title nobody owns, for one person", async () => {
    const { app, call, titles } = await start({});
    const image = "/api/search/images/radarr?url=x";
    const answer = await call("PUT", ARRIVAL, { title: "Arrival", year: 2016, overview: "They come.", imageUrl: image });
    expect(answer.json().items).toEqual([{
      key: "movie:329865", kind: "movie", service: "radarr", title: "Arrival", year: 2016, overview: "They come.",
      tmdbId: 329865, imageUrl: image, inLibrary: false, available: false,
    }]);
    expect(await titles("ben")).toEqual([]);
    expect((await call("DELETE", ARRIVAL)).json()).toEqual({ items: [] });
    expect((await app.inject({ method: "GET", url: "/api/v1/watch-later" })).statusCode).toBe(401);
  });

  it("refuses what isn't a title, and forgets pictures from elsewhere", async () => {
    const { call, saved } = await start({});
    expect((await call("PUT", ARRIVAL, {})).statusCode).toBe(400);
    expect((await call("PUT", "/movie/0", { title: "Arrival" })).statusCode).toBe(400);
    expect((await call("PUT", "/episode/1", { title: "Arrival" })).statusCode).toBe(404);
    await call("PUT", ARRIVAL, { title: "Arrival", imageUrl: "https://elsewhere.test/a.jpg" });
    expect(saved()[0]).not.toHaveProperty("imageUrl");
  });

  it("knows once a saved title is in the library", async () => {
    const { call } = await start({ library: [movie(), show] });
    await call("PUT", LOST, { title: "Lost", tmdbId: 4607 });
    const { items } = (await call("PUT", ARRIVAL, { title: "Arrival" })).json();
    expect(items).toMatchObject([
      { key: "movie:329865", inLibrary: true, available: true, imageUrl: expect.stringContaining("arrival") },
      { key: "series:73739", service: "sonarr", tvdbId: 73739, tmdbId: 4607, inLibrary: true },
    ]);
  });

  it("lets go of a movie once it is finished, for good", async () => {
    const home: Home = { library: [movie()] };
    const { call, titles, saved } = await start(home);
    await call("PUT", ARRIVAL, { title: "Arrival" });
    home.library = [movie({ PlaybackPositionTicks: 5, LastPlayedDate: AFTER })];
    expect(await titles()).toEqual(["Arrival"]);
    home.library = [movie({ Played: true, LastPlayedDate: AFTER })];
    expect(await titles()).toEqual([]);
    expect(saved()).toEqual([]);
  });

  it("lets go of a series once an episode is begun or finished", async () => {
    for (const watched of [{ begun: [episode(AFTER)] }, { finished: [episode(AFTER)] }]) {
      const home: Home = { library: [show], begun: [episode(AFTER, "another")] };
      const { call, titles } = await start(home);
      await call("PUT", LOST, { title: "Lost" });
      expect(await titles()).toEqual(["Lost"]);
      Object.assign(home, watched);
      expect(await titles()).toEqual([]);
    }
  });

  it("keeps what was seen before it was saved, to see again", async () => {
    const { call, titles } = await start({
      library: [movie({ Played: true, LastPlayedDate: BEFORE }), show], finished: [episode(BEFORE)],
    });
    await call("PUT", LOST, { title: "Lost" });
    await call("PUT", ARRIVAL, { title: "Arrival" });
    expect(await titles()).toEqual(["Arrival", "Lost"]);
  });

  it("still shows the list, and loses nothing, when Jellyfin doesn't answer", async () => {
    const { call } = await start({ down: true });
    const { items } = (await call("PUT", ARRIVAL, { title: "Arrival" })).json();
    expect(items).toMatchObject([{ title: "Arrival", inLibrary: null }]);
  });
});
