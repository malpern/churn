import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Answer } from "dns-packet";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import { readHomeAssistants } from "../src/home-assistant-discovery.js";
import { createHomeAssistantStore, parseHomeAssistantAddress } from "../src/home-assistant.js";
import type { AppleTvOptions } from "../src/routes/apple-tvs.js";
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

  /** Its sign-in: what it offers, what it has handed out, and refusals, which it counts as failed logins. */
  pkce = true;
  passSeconds = 1800;
  failedLogins = 0;
  private codes = new Map<string, { clientId: string; challenge: string | null }>();
  signIns = new Map<string, string>();
  passes = 0;

  /** Someone signs in on its page; the answer is where it sends the browser. */
  approve(page: string): URL {
    const asked = new URL(page);
    expect(asked.origin + asked.pathname).toBe(`${HA}/auth/authorize`);
    const { client_id, redirect_uri, state, response_type, code_challenge = null, code_challenge_method } =
      Object.fromEntries(asked.searchParams) as Record<string, string>;
    expect(response_type).toBe("code");
    expect(new URL(redirect_uri!).origin).toBe(new URL(client_id!).origin);
    expect(code_challenge_method).toBe(this.pkce ? "S256" : undefined);
    const code = `code-${this.codes.size + 1}`;
    this.codes.set(code, { clientId: client_id!, challenge: code_challenge });
    const back = new URL(redirect_uri!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", state!);
    return back;
  }

  private signIn(pathname: string, form: URLSearchParams): Response {
    if (pathname === "/auth/revoke") {
      this.signIns.delete(form.get("token") ?? "");
      return new Response("");
    }
    const refuse = () => {
      this.failedLogins += 1;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    };
    const pass = () => {
      this.passes += 1;
      this.token = `pass-${this.passes}`;
      return { access_token: this.token, token_type: "Bearer", expires_in: this.passSeconds };
    };
    if (form.get("grant_type") === "refresh_token") {
      const clientId = this.signIns.get(form.get("refresh_token") ?? "");
      return clientId && clientId === form.get("client_id") ? Response.json(pass()) : refuse();
    }
    const code = this.codes.get(form.get("code") ?? "");
    this.codes.delete(form.get("code") ?? "");
    const verifier = form.get("code_verifier");
    const proof = verifier === null ? null : createHash("sha256").update(verifier).digest("base64url");
    if (!code || code.clientId !== form.get("client_id") || code.challenge !== proof) return refuse();
    const refreshToken = `refresh-${this.passes + 1}`;
    this.signIns.set(refreshToken, code.clientId);
    return Response.json({ ...pass(), refresh_token: refreshToken });
  }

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
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return this.pkce ? Response.json({ code_challenge_methods_supported: ["S256"] }) : new Response("", { status: 404 });
    }
    if (url.pathname === "/auth/providers") return Response.json({ providers: [] });
    if (url.pathname.startsWith("/auth/")) return this.signIn(url.pathname, init?.body as URLSearchParams);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${this.token}`) {
      this.failedLogins += 1;
      return new Response("", { status: 401 });
    }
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

async function start(home: FakeHome, serverDir = tempDir(), appleTvs: Omit<AppleTvOptions, "store" | "wait"> = {}) {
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
    appleTvs: { wait: async (ms) => void waits.push(ms), ...appleTvs },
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
    await store.connect("http://other.test", { token: "t" }, "Ada");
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

describe("signing in to Home Assistant", () => {
  const CHURN = "https://churn.test";
  type Server = Awaited<ReturnType<typeof start>>;
  const browser = (server: Server) => ({ ...server.admin, origin: CHURN, host: "churn.test" });
  const begin = (server: Server, address = HA) =>
    server.call("POST", "/settings/home-assistant/sign-in", browser(server), { address });
  const comeBack = async (server: Server, back: URL, headers = server.admin) => {
    expect(back.href.startsWith(`${CHURN}/api/settings/home-assistant/callback?`)).toBe(true);
    return server.app.inject({ method: "GET", url: back.pathname + back.search, headers });
  };
  const outcome = async (response: ReturnType<typeof comeBack>) => {
    const { statusCode, headers } = await response;
    expect(statusCode).toBe(302);
    return String(headers.location).replace("/#/settings?home-assistant=", "");
  };
  const signIn = async (server: Server, home: FakeHome) =>
    outcome(comeBack(server, home.approve((await begin(server)).json().url)));

  it.each([true, false])("connects without a token to copy (PKCE: %s)", async (pkce) => {
    const home = new FakeHome();
    home.pkce = pkce;
    const server = await start(home);
    expect(await signIn(server, home)).toBe("connected");
    const settings = await server.call("GET", "/settings/home-assistant", server.admin);
    expect(settings.json()).toMatchObject({ configured: true, address: HA, addedBy: "Ada" });
    expect(settings.json().tvs).toHaveLength(2);
    expect((await server.choose(TV)).statusCode).toBe(200);
    expect((await server.play()).statusCode).toBe(204);

    const kept = readFileSync(server.stateFile, "utf8");
    expect(kept).toContain("refresh-1");
    expect(statSync(server.stateFile).mode & 0o777).toBe(0o600);
    expect(settings.body).not.toMatch(/refresh-|pass-/);
    // One pass did for all of it, and nothing looked like a failed login.
    expect([home.passes, home.failedLogins]).toEqual([1, 0]);
  });

  it("only finishes once, in the browser that asked, and in time", async () => {
    const home = new FakeHome();
    let now = Date.now();
    const server = await start(home, tempDir(), { now: () => now });
    const back = home.approve((await begin(server)).json().url);
    const other = {
      cookie: `churn_session=${server.app.sessionStore.create({ id: "admin2", name: "Eve", isAdmin: true }, "t").cookieValue}`,
    };
    expect(await outcome(comeBack(server, back, other))).toBe("expired");
    const forged = new URL(back);
    forged.searchParams.set("state", "made-up");
    expect(await outcome(comeBack(server, forged))).toBe("expired");
    expect((await comeBack(server, back, server.member)).statusCode).toBe(403);
    expect((await comeBack(server, back, {})).statusCode).toBe(401);
    expect(home.signIns.size).toBe(0);

    expect(await outcome(comeBack(server, back))).toBe("connected");
    expect(await outcome(comeBack(server, back))).toBe("expired");

    const late = home.approve((await begin(server)).json().url);
    now += 11 * 60_000;
    expect(await outcome(comeBack(server, late))).toBe("expired");
    expect(home.signIns.size).toBe(1);
  });

  it("starts only for an administrator's browser, at a Home Assistant", async () => {
    const home = new FakeHome();
    const server = await start(home);
    const url = "/settings/home-assistant/sign-in";
    expect((await server.call("POST", url, server.member, { address: HA })).statusCode).toBe(403);
    expect((await server.call("GET", "/settings/home-assistant/found", server.member)).statusCode).toBe(403);
    expect((await server.call("POST", url, server.admin, { address: HA })).json().error.code).toBe("browser_required");
    const elsewhere = { ...server.admin, origin: "https://evil.test", host: "churn.test" };
    expect((await server.call("POST", url, elsewhere, { address: HA })).statusCode).toBe(403);
    expect((await begin(server, "ftp://ha.test")).json().error.code).toBe("invalid_address");
    expect((await begin(server, "http://other.test")).json().error.code).toBe("home_assistant_unreachable");
  });

  it("says how it went, and leaves nothing behind when it fails", async () => {
    const home = new FakeHome();
    const server = await start(home);
    const back = home.approve((await begin(server)).json().url);
    const wrong = new URL(back);
    wrong.searchParams.set("code", "not-it");
    expect(await outcome(comeBack(server, wrong))).toBe("refused");

    const down = home.approve((await begin(server)).json().url);
    home.up = false;
    expect(await outcome(comeBack(server, down))).toBe("unreachable");
    home.up = true;

    home.players = "nonsense" as never;
    expect(await signIn(server, home)).toBe("failed");
    expect(home.signIns.size).toBe(0);
    expect((await server.call("GET", "/settings/home-assistant", server.admin)).json().configured).toBe(false);
  });

  it("renews its pass before it ends, also after a restart", async () => {
    const home = new FakeHome();
    let now = Date.now();
    const server = await start(home, tempDir(), { now: () => now });
    await signIn(server, home);
    await server.choose(TV);
    now += 29.5 * 60_000;
    expect((await server.play()).statusCode).toBe(204);
    expect(home.passes).toBe(2);

    const again = await start(home, server.serverDir);
    expect((await again.play()).statusCode).toBe(204);
    expect([home.passes, home.failedLogins]).toEqual([3, 0]);
  });

  it("keeps an unused sign-in from lapsing", async () => {
    const home = new FakeHome();
    const server = await start(home, tempDir(), { renewEveryMs: 20 });
    await signIn(server, home);
    await vi.waitFor(() => expect(home.passes).toBeGreaterThan(2));
  });

  it("stops asking once Home Assistant ends the sign-in, until connected again", async () => {
    const home = new FakeHome();
    const server = await start(home);
    await signIn(server, home);
    await server.choose(TV);
    home.signIns.clear();
    home.token = "none";
    for (let look = 0; look < 4; look += 1) {
      expect((await server.call("GET", "/settings/home-assistant", server.admin)).json()).toMatchObject({
        problem: "Home Assistant ended Churn's sign-in. Connect it again",
        tvs: [{ id: TV, chosen: true }],
      });
    }
    expect((await server.play()).json().error.code).toBe("home_assistant_token");
    // The pass it had, then one try at a new one.
    expect(home.failedLogins).toBe(2);

    expect(await signIn(server, home)).toBe("connected");
    expect((await server.play()).statusCode).toBe(204);
  });

  it("ends the sign-in there when it's replaced or disconnected", async () => {
    const home = new FakeHome();
    const server = await start(home);
    await signIn(server, home);
    const first = [...home.signIns.keys()];
    await signIn(server, home);
    expect(home.signIns.size).toBe(1);
    expect([...home.signIns.keys()]).not.toEqual(first);
    await server.call("DELETE", "/settings/home-assistant", server.admin);
    expect(home.signIns.size).toBe(0);
  });
});

describe("finding Home Assistant", () => {
  const service = "Home._home-assistant._tcp.local";
  const srv: Answer = { type: "SRV", name: service, data: { target: "abc.local", port: 8123 } };
  const a: Answer = { type: "A", name: "abc.local", data: "192.168.1.5" };
  const txt = (...data: string[]): Answer => ({ type: "TXT", name: service, data });

  it("offers what the network answered", async () => {
    const found = [{ name: "Home", address: "http://192.168.1.5:8123" }];
    let searches = 0;
    const server = await start(new FakeHome(), tempDir(), {
      find: async () => { searches += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return found; },
    });
    const look = () => server.call("GET", "/settings/home-assistant/found", server.admin);
    const [one, two] = await Promise.all([look(), look()]);
    expect([one.json(), two.json()]).toEqual([{ found }, { found }]);
    expect(searches).toBe(1);
  });

  it.each<[string, Answer[], object[]]>([
    ["its own address", [srv, a, txt("location_name=Beach House", "internal_url=http://ha.lan:8123", "base_url=http://x")],
      [{ name: "Beach House", address: "http://ha.lan:8123" }]],
    ["where it answered from, without one", [srv, a, txt("internal_url=", "base_url=")],
      [{ name: "Home", address: "http://192.168.1.5:8123" }]],
    ["nothing it can't reach", [srv], []],
    ["no address that isn't a web address", [srv, txt("internal_url=javascript:alert(1)")], []],
    ["one of each", [srv, a, srv, a], [{ name: "Home", address: "http://192.168.1.5:8123" }]],
    ["no other service", [{ ...srv, name: "TV._airplay._tcp.local" } as Answer, a], []],
  ])("reads %s", (_, records, found) => {
    expect(readHomeAssistants(records)).toEqual(found);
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
