import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import { clearMetadataCache } from "../src/radarr-metadata.js";
import { createTrailerFiles, youtubeId, ytDlpArguments, type FetchTrailer } from "../src/trailers.js";
import { buildServer } from "./support/build-server.js";

vi.setConfig({ testTimeout: 15_000 });
/** Waits as long as a busy machine needs; the default of one second is too short. */
const settles = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000 });

const FILM = 329865;
const ID = "7W1m5ER3I1Y";
const SHOW_ID = "y-cqqAJIXhs";
const BYTES = "0123456789";

beforeEach(() => clearMetadataCache());
afterEach(() => vi.unstubAllGlobals());

function folder(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-trailers-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const writes: FetchTrailer = (_, file) => writeFile(file, BYTES);

/** The server, with an outside world that exists only here. */
async function start(fetchTrailer: FetchTrailer = writes) {
  const serverDir = folder();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith(`/movie/${FILM}`)) return Response.json({ TmdbId: FILM, Title: "Arrival", YoutubeTrailerId: ID });
    if (url.endsWith("/movie/5")) return Response.json({ TmdbId: 5, Title: "No Trailer", YoutubeTrailerId: "" });
    if (url.includes("/Items/show-1") || url.includes("Ids=show-1")) {
      const item = { Id: "show-1", Name: "The Bear", Type: "Series", RemoteTrailers: [{ Url: "https://vimeo.com/1" }, { Url: `https://www.youtube.com/watch?v=${SHOW_ID}` }] };
      return Response.json(url.includes("Ids=") ? { Items: [item] } : item);
    }
    return new Response(null, { status: 404 });
  }));
  const app = await buildServer(loadConfig({ serverDir, env: {}, readDotEnv: false, detectLan: () => undefined }), { fetchTrailer });
  onTestFinished(() => app.close());
  const session = (isAdmin: boolean) => ({
    cookie: `churn_session=${app.sessionStore.create({ id: isAdmin ? "admin" : "kid", name: "Ada", isAdmin }, "token").cookieValue}`,
  });
  const call = (method: "GET" | "POST" | "DELETE", url: string, headers: Record<string, string> = session(false)) =>
    app.inject({ method, url: `/api/v1${url}`, headers });
  const turnOn = async () => {
    expect((await call("POST", "/settings/connections/trailers/on", session(true))).statusCode).toBe(200);
  };
  const ready = () => settles(async () =>
    expect((await call("GET", `/trailers/movie/${FILM}`)).json()).toMatchObject({ file: "ready" }));
  return { call, session, turnOn, ready };
}

describe("a title's trailer", () => {
  it("names the YouTube video, and fetches nothing, until an administrator turns that on", async () => {
    const fetchTrailer = vi.fn(writes);
    const { call } = await start(fetchTrailer);
    expect((await call("POST", `/trailers/movie/${FILM}`)).json()).toEqual({ state: "ok", youtubeId: ID, file: "off" });
    expect(fetchTrailer).not.toHaveBeenCalled();
  });

  it("fetches it once when asked, then plays it from here", async () => {
    let finish = () => {};
    const fetchTrailer = vi.fn<FetchTrailer>(async (id, file) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      await writes(id, file);
    });
    const { call, turnOn, ready } = await start(fetchTrailer);
    await turnOn();
    expect((await call("GET", `/trailers/movie/${FILM}`)).json()).toEqual({ state: "ok", youtubeId: ID, file: "available" });
    const asked = await Promise.all([1, 2, 3].map(() => call("POST", `/trailers/movie/${FILM}`)));
    for (const answer of asked) expect(answer.json()).toEqual({ state: "ok", youtubeId: ID, file: "fetching" });
    await settles(() => expect(fetchTrailer).toHaveBeenCalledTimes(1));
    expect((await call("GET", `/trailers/file/${ID}`)).statusCode).toBe(404);
    finish();
    await ready();
    const { fileUrl } = (await call("POST", `/trailers/movie/${FILM}`)).json();
    expect(fileUrl).toBe(`/api/trailers/file/${ID}`);
    expect((await call("GET", `/trailers/file/${ID}`)).body).toBe(BYTES);
    expect(fetchTrailer).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["bytes=2-4", 206, "234", "bytes 2-4/10"], ["bytes=7-", 206, "789", "bytes 7-9/10"], ["bytes=-2", 206, "89", "bytes 8-9/10"],
    ["bytes=0-99", 206, BYTES, "bytes 0-9/10"], ["bytes=10-", 416, "", "bytes */10"], ["bytes=4-2", 200, BYTES, undefined],
  ])("answers %s with %d", async (range, status, body, contentRange) => {
    const { call, session, turnOn, ready } = await start();
    await turnOn();
    await call("POST", `/trailers/movie/${FILM}`);
    await ready();
    const answer = await call("GET", `/trailers/file/${ID}`, { ...session(false), range });
    expect(answer.statusCode).toBe(status);
    expect(answer.body).toBe(body);
    expect(answer.headers["content-range"]).toBe(contentRange);
  });

  it("answers as soon as it's ready, when asked to wait", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const fetchTrailer = vi.fn<FetchTrailer>(async (id, file) => {
      await gate;
      await writes(id, file);
    });
    const { call, turnOn } = await start(fetchTrailer);
    await turnOn();
    expect((await call("POST", `/trailers/movie/${FILM}?early=1`)).json()).toMatchObject({ file: "fetching" });
    let answered = false;
    const asked = call("POST", `/trailers/movie/${FILM}?wait=1`).then((answer) => { answered = true; return answer; });
    await settles(() => expect(fetchTrailer).toHaveBeenCalledTimes(1));
    expect(answered).toBe(false);
    finish();
    expect((await asked).json()).toMatchObject({ file: "ready", fileUrl: `/api/trailers/file/${ID}` });
  });

  it("finds a show's in the library", async () => {
    const { call } = await start();
    expect((await call("GET", "/trailers/show/136315?itemId=show-1")).json()).toMatchObject({ youtubeId: SHOW_ID });
  });

  it("says when there is none", async () => {
    const { call } = await start();
    expect((await call("GET", "/trailers/movie/5")).json()).toEqual({ state: "none" });
    expect((await call("GET", "/trailers/show/9")).json()).toEqual({ state: "none" });
  });

  it("says when it couldn't be had, still naming the video, and doesn't try again at once", async () => {
    const fetchTrailer = vi.fn<FetchTrailer>(() => Promise.reject(new Error("Sign in to confirm")));
    const { call, turnOn } = await start(fetchTrailer);
    await turnOn();
    await call("POST", `/trailers/movie/${FILM}`);
    await settles(async () =>
      expect((await call("GET", `/trailers/movie/${FILM}`)).json()).toEqual({ state: "ok", youtubeId: ID, file: "failed" }));
    expect((await call("POST", `/trailers/movie/${FILM}`)).json()).toMatchObject({ file: "failed" });
    expect(fetchTrailer).toHaveBeenCalledTimes(1);
  });

  it("is an administrator's to turn on and off, for people who are signed in", async () => {
    const { call, session, turnOn, ready } = await start();
    expect((await call("POST", "/settings/connections/trailers/on")).statusCode).toBe(403);
    expect((await call("POST", "/settings/connections/claude/on", session(true))).statusCode).toBe(404);
    expect((await call("GET", `/trailers/movie/${FILM}`, {})).statusCode).toBe(401);
    expect((await call("GET", `/trailers/file/${ID}`, {})).statusCode).toBe(401);
    await turnOn();
    await call("POST", `/trailers/movie/${FILM}`);
    await ready();
    const { connections } = (await call("DELETE", "/settings/connections/trailers", session(true))).json();
    expect(connections.find((entry: { id: string }) => entry.id === "trailers")).toMatchObject({ state: "off", methods: ["switch"] });
    expect((await call("GET", `/trailers/file/${ID}`)).statusCode).toBe(404);
  });
});

describe("the trailers kept", () => {
  it("include one just fetched, whatever date its file came with", async () => {
    const dir = folder();
    for (let n = 0; n < 40; n += 1) writeFileSync(path.join(dir, `old${String(n).padStart(8, "0")}.mp4`), BYTES);
    const trailers = createTrailerFiles({
      dir,
      // yt-dlp gives the file the date the video was uploaded.
      fetch: async (_, file) => {
        writeFileSync(file, BYTES);
        utimesSync(file, new Date("2016-08-16"), new Date("2016-08-16"));
      },
    });
    await trailers.start(ID);
    await settles(async () => expect(await trailers.state(ID)).not.toBe("fetching"));
    expect(await trailers.state(ID)).toBe("ready");
    expect(readdirSync(dir).filter((name) => name.endsWith(".mp4"))).toHaveLength(40);
  });

  it("are the ones watched last", async () => {
    const dir = folder();
    mkdirSync(dir, { recursive: true });
    const old = (n: number) => `old${String(n).padStart(8, "0")}`;
    for (let n = 0; n < 40; n += 1) {
      writeFileSync(path.join(dir, `${old(n)}.mp4`), BYTES);
      utimesSync(path.join(dir, `${old(n)}.mp4`), 1000 + n, 1000 + n);
    }
    const files = createTrailerFiles({ dir, fetch: writes });
    await files.start(old(0));
    await files.start(ID);
    await settles(() => expect(readdirSync(dir)).toHaveLength(40));
    await settles(async () => expect(await files.state(ID)).toBe("ready"));
    expect(readdirSync(dir)).toContain(`${old(0)}.mp4`);
    expect(readdirSync(dir)).not.toContain(`${old(1)}.mp4`);
  });

  it("are fetched two at a time", async () => {
    let now = 0;
    let most = 0;
    const files = createTrailerFiles({ dir: folder(), fetch: async (id, file) => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await writes(id, file);
      now -= 1;
    } });
    const ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd", "eeeeeeeeeee"];
    await Promise.all(ids.map((id) => files.start(id)));
    await settles(async () => expect(await Promise.all(ids.map((id) => files.state(id)))).toEqual(ids.map(() => "ready")));
    expect(most).toBe(2);
  });

  const id = (n: number) => `film${String(n).padStart(7, "0")}`;

  it("fetched early never hold up one asked for", async () => {
    const started: string[] = [];
    const files = createTrailerFiles({ dir: folder(), fetch: (name) => { started.push(name); return new Promise(() => {}); } });
    expect(await files.startEarly(id(1))).toBe("fetching");
    expect(await files.startEarly(id(2))).toBe("fetching");
    expect(await files.startEarly(id(3))).toBe("none");
    expect(await files.start(id(4))).toBe("fetching");
    await settles(() => expect([...started].sort()).toEqual([id(1), id(2), id(4)]));
    // Pressed while it is on its way: the same one, not another.
    expect(await files.start(id(1))).toBe("fetching");
    expect(await files.settled(id(1), 5)).toBe("fetching");
    expect(started).toHaveLength(3);
  });

  it("are fetched early only so often, and still whenever asked for", async () => {
    let time = 1_000_000;
    const files = createTrailerFiles({ dir: folder(), fetch: writes, now: () => time });
    for (let n = 0; n < 30; n += 1) {
      expect(await files.startEarly(id(n))).toBe("fetching");
      expect(await files.settled(id(n), 5_000)).toBe("ready");
    }
    expect(await files.startEarly(id(30))).toBe("none");
    expect(await files.start(id(30))).toBe("fetching");
    time += 61 * 60_000;
    expect(await files.startEarly(id(31))).toBe("fetching");
    await files.settled(id(30), 5_000);
    await files.settled(id(31), 5_000);
  });

  it("aren't fetched early for a while once YouTube refuses one", async () => {
    let time = 1_000_000;
    let refuses = true;
    const files = createTrailerFiles({ dir: folder(), now: () => time, fetch: (name, file) =>
      refuses ? Promise.reject(new Error("Sign in to confirm")) : writes(name, file) });
    await files.startEarly(id(1));
    expect(await files.settled(id(1), 5_000)).toBe("failed");
    refuses = false;
    expect(await files.startEarly(id(2))).toBe("none");
    expect(await files.start(id(2))).toBe("fetching");
    expect(await files.settled(id(2), 5_000)).toBe("ready");
    time += 11 * 60_000;
    expect(await files.startEarly(id(3))).toBe("fetching");
    await files.settled(id(3), 5_000);
  });

  it("never take a name that isn't a YouTube id", async () => {
    const fetchTrailer = vi.fn(writes);
    const files = createTrailerFiles({ dir: folder(), fetch: fetchTrailer });
    expect(await files.start("../../../etc")).toBe("failed");
    expect(await files.file("../secret.x")).toBeNull();
    expect(fetchTrailer).not.toHaveBeenCalled();
    // An id may start with a dash, which must not read as an option.
    expect(ytDlpArguments("-abcdefghij", "/x.mp4").slice(-2)).toEqual(["--", "https://www.youtube.com/watch?v=-abcdefghij"]);
  });
});

it.each([
  [`https://www.youtube.com/watch?v=${ID}`, ID], [`https://youtu.be/${ID}?t=3`, ID], [`https://www.youtube.com/embed/${ID}`, ID],
  [`https://youtube.com.evil.test/watch?v=${ID}`, undefined], ["not an address", undefined], [undefined, undefined],
])("reads the id in %s", (address, id) => expect(youtubeId(address)).toBe(id));
