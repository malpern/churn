import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { createHomeAssistantStore, parseHomeAssistantAddress } from "../src/home-assistant.js";
import { buildServer as buildUncheckedServer } from "../src/server.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
const HA = "http://ha.test:8123";
const TOKEN = "secret-ha-token";
const TV = "media_player.living_room";

afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-apple-tvs-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A Home Assistant and a Jellyfin that exist only in the test. Nothing else is reachable. */
class FakeHome {
  token = TOKEN;
  up = true;
  /** The TV's state at each look; the last one stays. */
  states = ["idle"];
  serviceStatus = 200;
  calls: Array<{ service: string; body: unknown }> = [];
  paths: string[] = [];
  jellyfin: () => Response = () => Response.json({ Id: "m1", Name: "Arrival", Type: "Movie" });
  players: Array<Record<string, unknown>> = [
    { entity_id: TV, state: "idle", attributes: { friendly_name: "Living Room", supported_features: 512 | 128 } },
    { entity_id: "media_player.bedroom", state: "off", attributes: { friendly_name: "Bedroom", supported_features: 512 } },
    { entity_id: "media_player.radio", state: "on", attributes: { friendly_name: "Radio", supported_features: 1 } },
    { entity_id: "light.hall", state: "on", attributes: { friendly_name: "Hall", supported_features: 512 } },
  ];

  install(): this {
    vi.stubGlobal("fetch", vi.fn((input: string | URL | Request, init?: RequestInit) => this.answer(String(input), init)));
    return this;
  }

  private async answer(address: string, init?: RequestInit): Promise<Response> {
    const url = new URL(address);
    if (url.origin === "http://jellyfin.test:8096") return this.jellyfin();
    if (url.origin !== HA || !this.up) throw new TypeError("fetch failed");
    expect(init?.redirect).toBe("error");
    this.paths.push(url.pathname);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${this.token}`) return new Response("", { status: 401 });
    if (url.pathname === "/api/states") return Response.json(this.players);
    if (url.pathname.startsWith("/api/states/")) {
      const id = url.pathname.slice("/api/states/".length);
      if (!this.players.some((player) => player.entity_id === id)) return new Response("{}", { status: 404 });
      const state = this.states.length > 1 ? this.states.shift() : this.states[0];
      return Response.json({ entity_id: id, state });
    }
    if (url.pathname.startsWith("/api/services/media_player/")) {
      this.calls.push({ service: url.pathname.split("/").pop()!, body: JSON.parse(String(init?.body)) });
      return new Response("[]", { status: this.serviceStatus });
    }
    return new Response("{}", { status: 404 });
  }
}

async function start(home: FakeHome, serverDir = tempDir()) {
  home.install();
  const waits: number[] = [];
  const config = {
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
  } as unknown as AppConfig;
  const app = await buildUncheckedServer(config, {
    onResponse: contract.check,
    appleTvs: { wait: async (ms) => void waits.push(ms) },
  });
  onTestFinished(() => app.close());
  // Churn takes settings only from an administrator's browser, never a paired phone.
  const admin: Record<string, string> = {
    cookie: `churn_session=${app.sessionStore.create({ id: "admin", name: "Ada", isAdmin: true }, "jellyfin-token").cookieValue}`,
  };
  const member: Record<string, string> = {
    authorization: `Bearer ${
      app.sessionStore.create({ id: "kid", name: "Kim", isAdmin: false }, "jellyfin-token", {
        kind: "device", deviceId: "d2", deviceName: "iPhone", deviceKind: "phone",
      }).cookieValue
    }`,
  };
  const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, headers: Record<string, string>, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, headers, ...(payload ? { payload } : {}) });
  const connect = (address = HA, token = TOKEN) => call("PUT", "/settings/home-assistant", admin, { address, token });
  const choose = (...ids: string[]) => call("PUT", "/settings/home-assistant/tvs", admin, { ids });
  const play = (id = TV, itemId: unknown = "m1") => call("POST", `/apple-tvs/${id}/play`, member, { itemId } as object);
  return { app, call, admin, member, connect, choose, play, waits, stateFile: path.join(serverDir, "state", "home-assistant.json"), serverDir };
}

describe("setting up Home Assistant", () => {
  it("is off until connected and a TV is chosen", async () => {
    const home = new FakeHome();
    const { call, admin, member, connect, choose, play } = await start(home);
    expect((await call("GET", "/settings/home-assistant", admin)).json()).toEqual({ configured: false, tvs: [] });
    expect((await call("GET", "/apple-tvs", member)).json()).toEqual({ tvs: [] });
    expect((await play()).statusCode).toBe(404);

    const connected = (await connect("ha.test:8123")).json();
    expect(connected).toMatchObject({ configured: true, address: HA, addedBy: "Ada" });
    expect(connected.tvs).toEqual([
      { id: "media_player.bedroom", name: "Bedroom", chosen: false },
      { id: TV, name: "Living Room", chosen: false },
    ]);
    expect((await call("GET", "/apple-tvs", member)).json()).toEqual({ tvs: [] });
    expect((await play()).statusCode).toBe(404);

    expect((await choose(TV)).statusCode).toBe(200);
    expect((await call("GET", "/apple-tvs", member)).json()).toEqual({ tvs: [{ id: TV, name: "Living Room" }] });
    expect(home.calls).toEqual([]);
    // Anything only a Home Assistant administrator may ask counts as a failed login there.
    expect(new Set(home.paths)).toEqual(new Set(["/api/states"]));
  });

  it("is only for administrators", async () => {
    const { call, member } = await start(new FakeHome());
    const answers = await Promise.all([
      call("GET", "/settings/home-assistant", member),
      call("PUT", "/settings/home-assistant", member, { address: HA, token: TOKEN }),
      call("PUT", "/settings/home-assistant/tvs", member, { ids: [TV] }),
      call("DELETE", "/settings/home-assistant", member),
    ]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([403, 403, 403, 403]);
    expect((await call("GET", "/apple-tvs", {})).statusCode).toBe(401);
    expect((await call("POST", `/apple-tvs/${TV}/play`, {}, { itemId: "m1" })).statusCode).toBe(401);
  });

  it("never sends the token back, and keeps it in a private file", async () => {
    const { call, admin, connect, choose, stateFile } = await start(new FakeHome());
    const bodies = [await connect(), await choose(TV), await call("GET", "/settings/home-assistant", admin), await call("GET", "/apple-tvs", admin)];
    for (const { body } of bodies) expect(body).not.toContain(TOKEN);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(stateFile, "utf8")).toContain(TOKEN);
  });

  it("saves nothing Home Assistant refused or that isn't an address", async () => {
    const home = new FakeHome();
    const { call, admin, connect } = await start(home);
    expect((await connect(HA, "wrong")).json().error.code).toBe("invalid_token");
    expect((await connect(HA, "two words")).json().error.code).toBe("invalid_token");
    expect((await connect("ftp://ha.test")).json().error.code).toBe("invalid_address");
    home.up = false;
    expect((await connect()).json().error.code).toBe("home_assistant_unreachable");
    home.up = true;
    expect((await call("GET", "/settings/home-assistant", admin)).json()).toEqual({ configured: false, tvs: [] });
  });

  it("keeps the TVs with a new token, but not for another Home Assistant", async () => {
    const home = new FakeHome();
    const { call, admin, member, connect, choose, stateFile } = await start(home);
    await connect();
    await choose(TV);
    home.token = "newer";
    expect((await call("GET", "/settings/home-assistant", admin)).json()).toMatchObject({
      problem: "Home Assistant did not accept that token",
      tvs: [{ id: TV, chosen: true }],
    });
    await connect(HA, "newer");
    expect((await call("GET", "/apple-tvs", member)).json().tvs).toHaveLength(1);

    const store = createHomeAssistantStore({ stateDir: path.dirname(stateFile) });
    await store.connect("http://other.test", "t", "Ada");
    expect(store.get()?.tvs).toEqual([]);
  });

  it("can turn TVs off, or disconnect, while Home Assistant is down", async () => {
    const home = new FakeHome();
    const { call, admin, member, connect, choose } = await start(home);
    await connect();
    await choose(TV, "media_player.bedroom");
    home.up = false;
    expect((await choose(TV)).json().tvs).toEqual([{ id: TV, name: "Living Room", chosen: true }]);
    expect((await choose("media_player.bedroom")).statusCode).toBe(502);
    expect((await call("DELETE", "/settings/home-assistant", admin)).json()).toEqual({ configured: false, tvs: [] });
    expect((await call("GET", "/apple-tvs", member)).json()).toEqual({ tvs: [] });
  });

  it("only takes TVs Home Assistant has", async () => {
    const { connect, choose } = await start(new FakeHome());
    expect((await choose(TV)).statusCode).toBe(409);
    await connect();
    expect((await choose("media_player.elsewhere")).json().error.code).toBe("invalid_tvs");
    expect((await choose("light.hall")).json().error.code).toBe("invalid_tvs");
  });

  it("is still set up after a restart, and off if the file is damaged", async () => {
    const first = await start(new FakeHome());
    await first.connect();
    await first.choose(TV);
    const second = await start(new FakeHome(), first.serverDir);
    expect((await second.call("GET", "/apple-tvs", second.member)).json().tvs).toHaveLength(1);

    const stateDir = tempDir();
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "home-assistant.json"), `{"token":"${TOKEN}" oops`);
    const warnings: string[] = [];
    expect(createHomeAssistantStore({ stateDir, onWarning: (message) => warnings.push(message) }).get()).toBeNull();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(TOKEN);
  });
});

describe("playing on an Apple TV", () => {
  async function ready(home: FakeHome) {
    const server = await start(home);
    await server.connect();
    await server.choose(TV);
    return server;
  }
  const opened = { service: "play_media", body: { entity_id: TV, media_content_type: "url", media_content_id: "churn://play/m1" } };

  it("opens the title in the TV app, for anyone signed in", async () => {
    const home = new FakeHome();
    const { play, waits } = await ready(home);
    expect((await play()).statusCode).toBe(204);
    expect(home.calls).toEqual([opened]);
    expect(waits).toEqual([]);
  });

  it("wakes a sleeping TV first", async () => {
    const home = new FakeHome();
    home.states = ["off", "off", "unavailable", "idle"];
    const { play, waits } = await ready(home);
    expect((await play()).statusCode).toBe(204);
    expect(home.calls).toEqual([{ service: "turn_on", body: { entity_id: TV } }, opened]);
    expect(waits).toEqual([1000, 1000, 1000]);
  });

  it("says so when the TV won't wake or isn't connected, and opens nothing", async () => {
    const home = new FakeHome();
    const { play } = await ready(home);
    home.states = ["off"];
    expect((await play()).json().error).toMatchObject({ code: "tv_asleep", message: expect.stringContaining("Living Room") });
    home.states = ["unavailable"];
    expect((await play()).json().error.code).toBe("tv_unavailable");
    home.players = [];
    expect((await play()).json().error.code).toBe("tv_unavailable");
    expect(home.calls.filter((call) => call.service === "play_media")).toEqual([]);
  });

  it("only uses the TVs that were chosen", async () => {
    const home = new FakeHome();
    const { play } = await ready(home);
    expect((await play("media_player.bedroom")).json().error.code).toBe("tv_not_found");
    expect(home.calls).toEqual([]);
  });

  it("only sends a movie or episode this person may see", async () => {
    const home = new FakeHome();
    const { play } = await ready(home);
    for (const bad of ["", "../m1", "m1?x=1", "a".repeat(65), 7, null]) {
      expect((await play(TV, bad)).statusCode, String(bad)).toBe(400);
    }
    home.jellyfin = () => new Response("{}", { status: 404 });
    expect((await play()).json().error.code).toBe("item_not_found");
    home.jellyfin = () => Response.json({ Id: "s1", Name: "The Bear", Type: "Series" });
    expect((await play()).json().error.code).toBe("invalid_item");
    expect(home.calls).toEqual([]);
  });

  it("explains a Home Assistant that is down, refuses or fails", async () => {
    const home = new FakeHome();
    const { play } = await ready(home);
    home.serviceStatus = 500;
    expect((await play()).json().error.code).toBe("home_assistant_error");
    home.token = "changed";
    const refused = await play();
    // Not a 401: the person is still signed in to churn.
    expect([refused.statusCode, refused.json().error.code]).toEqual([502, "home_assistant_token"]);
    home.up = false;
    expect((await play()).json().error.code).toBe("home_assistant_unreachable");
  });
});

describe("the address", () => {
  it.each([
    ["homeassistant.local:8123", "http://homeassistant.local:8123"],
    [" https://ha.example.net/lovelace?x ", "https://ha.example.net"],
    ["http://192.168.1.5:8123/", "http://192.168.1.5:8123"],
    ["http://me:pw@ha.test", null],
    ["file:///etc/passwd", null],
    ["", null],
    ["not an address", null],
  ])("reads %s", (text, origin) => {
    expect(parseHomeAssistantAddress(text)).toBe(origin);
  });
});
