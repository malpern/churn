import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createMemorySessionStore } from "../src/auth.js";
import { loadConfig, type AppConfig } from "../src/config.js";
import {
  cleanDeviceName,
  createPairingStore,
  generatePairingCode,
  isPairingCode,
  normalizeCode,
} from "../src/device-pairing.js";
import { createDeviceInviteStore } from "../src/device-invites.js";
import { buildServer as buildUncheckedServer } from "../src/server.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
const buildServer: typeof buildUncheckedServer = (config, options = {}) =>
  buildUncheckedServer(config, { ...options, onResponse: contract.check });

afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

/** A config whose state lives in a temporary directory of this test's own. */
function makeConfig(): AppConfig {
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-pairing-"));
  return {
    host: "127.0.0.1",
    port: 4000,
    serverDir,
    frontendDist: path.join(serverDir, "no-frontend"),
    requestTimeoutMs: 500,
    releaseTimeoutMs: 500,
    searchTimeoutMs: 500,
    sessionTtlMs: 12 * 60 * 60 * 1000,
    stateDir: path.join(serverDir, "state"),
    cookieSecure: "auto",
    jellyfinPublicUrl: "http://jellyfin.test:8096",
    jellyfinPublicUrlExplicit: true,
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "jellyfin-key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" },
    prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
  } as unknown as AppConfig;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const admin = { Id: "user-1", Name: "Ada", Policy: { IsAdministrator: true } };

interface FakeJellyfin {
  quickConnectEnabled: boolean;
  authorized: Set<string>;
  loggedOut: string[];
  /** Device names Jellyfin saw on Quick Connect requests. */
  deviceHeaders: string[];
  /** Everyone with an account, by id. */
  users: Map<string, { Id: string; Name: string; Policy?: { IsAdministrator: boolean } }>;
}

/** A Jellyfin that does password sign-in and Quick Connect, and records sign-outs. */
function installJellyfin(): FakeJellyfin {
  const fake: FakeJellyfin = { quickConnectEnabled: true, authorized: new Set(), loggedOut: [], deviceHeaders: [], users: new Map([[admin.Id, admin]]) };
  const signsIn = new Map<string, string>();
  let next = 0;
  const secrets = new Map<string, string>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (url.pathname === "/Users/AuthenticateByName") {
        return jsonResponse({ AccessToken: "browser-token", User: admin });
      }
      if (url.pathname === "/QuickConnect/Enabled") return jsonResponse(fake.quickConnectEnabled);
      if (url.pathname === "/QuickConnect/Initiate") {
        if (!fake.quickConnectEnabled) return jsonResponse({}, 401);
        fake.deviceHeaders.push(headers.get("x-emby-device-name") ?? "");
        next += 1;
        secrets.set(`QC${next}`, `secret-${next}`);
        return jsonResponse({ Code: `QC${next}`, Secret: `secret-${next}`, Authenticated: false });
      }
      if (url.pathname === "/QuickConnect/Authorize") {
        // Authorized as the person approving, with their own token: the
        // browser's, or a paired app's own device session.
        const token = headers.get("x-emby-token") ?? "";
        const approver = token === "browser-token" || token.startsWith("device-token-for-");
        // As in Jellyfin, the server's own key may name anybody; a person, only themselves.
        const userId = url.searchParams.get("userId") ?? "";
        if (token === "jellyfin-key" ? !fake.users.has(userId) : !approver || userId !== admin.Id) {
          return jsonResponse({}, 401);
        }
        signsIn.set(url.searchParams.get("code") ?? "", userId);
        fake.authorized.add(url.searchParams.get("code") ?? "");
        return jsonResponse(true);
      }
      if (url.pathname === "/Users/AuthenticateWithQuickConnect") {
        const secret = (JSON.parse(String(init?.body)) as { Secret: string }).Secret;
        const code = [...secrets].find(([, value]) => value === secret)?.[0];
        if (!code || !fake.authorized.has(code)) return jsonResponse({}, 401);
        return jsonResponse({ AccessToken: `device-token-for-${code}`, User: fake.users.get(signsIn.get(code) ?? "") });
      }
      if (url.pathname === "/Users") return jsonResponse([...fake.users.values()]);
      if (url.pathname === "/Users/New") {
        const { Name } = JSON.parse(String(init?.body)) as { Name: string };
        // As Jellyfin 10.11 answers: a bare 400 for the curly apostrophe, "&", "," and the like.
        if (/[^\p{L}\p{M}\p{N}\p{Pc} \-'.@+]/u.test(Name)) return jsonResponse("Error processing request.", 400);
        const user = { Id: `user-${fake.users.size + 1}`, Name };
        fake.users.set(user.Id, user);
        return jsonResponse(user);
      }
      if (/^\/Users\/[^/]+\/Password$/.test(url.pathname) || url.pathname === "/Users/Password") return new Response(null, { status: 204 });
      if (url.pathname === "/Sessions/Logout") {
        fake.loggedOut.push(headers.get("x-emby-token") ?? "");
        return new Response(null, { status: 204 });
      }
      return jsonResponse({}, 404);
    }),
  );
  return fake;
}

async function signIn(app: Awaited<ReturnType<typeof buildServer>>): Promise<string> {
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { username: "Ada", password: "secret" },
  });
  expect(response.statusCode).toBe(200);
  const header = response.headers["set-cookie"];
  return (Array.isArray(header) ? header[0] : header)!.split(";")[0]!;
}

async function startPairing(
  app: Awaited<ReturnType<typeof buildServer>>,
  deviceName = "Living Room TV",
  deviceKind?: string,
) {
  const payload = deviceKind === undefined ? { deviceName } : { deviceName, deviceKind };
  const response = await app.inject({ method: "POST", url: "/api/v1/tv/pair/start", payload });
  expect(response.statusCode).toBe(200);
  return response.json() as { code: string; pollToken: string; approvePath: string; signInPath: string; pollIntervalSeconds: number };
}

describe("pairing codes", () => {
  it("are six easy-to-read characters, accepted however they are typed", () => {
    for (let index = 0; index < 200; index += 1) {
      const code = generatePairingCode();
      expect(code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
      expect(isPairingCode(code.toLowerCase())).toBe(true);
    }
    expect(normalizeCode("ab-c d2e")).toBe("ABCD2E");
    expect(isPairingCode("ABC0EF")).toBe(false);
    expect(isPairingCode("ABCDE")).toBe(false);
  });

  it("expire, and only the device's own token can poll them", () => {
    let now = 1_000;
    const store = createPairingStore({ now: () => now, ttlMs: 60_000 });
    const created = store.create({ deviceName: "TV", deviceKind: "tv", deviceId: "d1", quickConnectCode: "Q", quickConnectSecret: "S" })!;
    expect(store.getForDevice(created.pairing.code, created.pollToken)).toBeDefined();
    expect(store.getForDevice(created.pairing.code, "someone-else")).toBeUndefined();
    expect(store.get(created.pairing.code.toLowerCase())).toBeDefined();
    now += 60_000;
    expect(store.get(created.pairing.code)).toBeUndefined();
  });
});

describe("device names", () => {
  it("are over a minute after the device first collects its sign-in", () => {
    let clock = 0;
    const store = createPairingStore({ now: () => clock });
    const { pairing, pollToken } = store.create({
      deviceName: "TV", deviceKind: "tv", deviceId: "tv", quickConnectCode: "QC", quickConnectSecret: "secret",
    })!;
    store.collected(pairing, 60_000);
    clock = 59_000;
    expect(store.getForDevice(pairing.code, pollToken)).toBe(pairing);
    // Asking again doesn't buy more time.
    store.collected(pairing, 60_000);
    clock = 60_000;
    expect(store.getForDevice(pairing.code, pollToken)).toBeUndefined();
  });

  it("drop quotes and control characters, so they are safe inside Jellyfin's header", () => {
    expect(cleanDeviceName('Living "Room"\r\nTV\\')).toBe("Living Room TV");
    expect(cleanDeviceName("  Bedroom   Apple TV ")).toBe("Bedroom Apple TV");
    expect(cleanDeviceName("x".repeat(100))).toHaveLength(60);
    expect(cleanDeviceName("\n\t")).toBeUndefined();
    expect(cleanDeviceName(42)).toBeUndefined();
  });
});

/** Pairs a device from the dashboard and returns its token. */
async function pairFromDashboard(
  app: Awaited<ReturnType<typeof buildServer>>,
  cookie: string,
  deviceName: string,
  deviceKind?: string,
): Promise<string> {
  const started = await startPairing(app, deviceName, deviceKind);
  await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve`, headers: { cookie } });
  const delivered = await app.inject({
    method: "GET",
    url: `/api/tv/pair/${started.code}`,
    headers: { "x-churn-pair-token": started.pollToken },
  });
  return delivered.json().token as string;
}

describe("device names", () => {
  it("lose what can't be seen or turns the text around", () => {
    expect(cleanDeviceName("\u202eVT\u202c Living\u200b Room\u2066")).toBe("VT Living Room");
    expect(cleanDeviceName("\u200b\u2060")).toBeUndefined();
  });
});

describe("device pairing", () => {
  it("pairs a TV approved from the dashboard, and the TV signs in with its own token", async () => {
    const jellyfin = installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);

    // The TV, signed out, starts pairing and polls.
    const started = await startPairing(app);
    expect(started.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
    expect(started.approvePath).toBe(`/#/pair?code=${started.code}`);
    expect(started.signInPath).toBe(`/#/sign-in-device?code=${started.code}`);
    expect(jellyfin.deviceHeaders).toEqual(["Living Room TV"]);
    const poll = () =>
      app.inject({
        method: "GET",
        url: `/api/v1/tv/pair/${started.code}`,
        headers: { "x-churn-pair-token": started.pollToken },
      });
    expect((await poll()).json()).toEqual({ status: "pending" });

    // A person signed in to the dashboard sees what they're approving, then approves.
    const details = await app.inject({
      method: "GET",
      url: `/api/tv/pair/${started.code.toLowerCase()}/details`,
      headers: { cookie },
    });
    expect(details.json()).toMatchObject({ code: started.code, deviceName: "Living Room TV", status: "pending" });
    const approved = await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve`, headers: { cookie } });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().device).toMatchObject({ name: "Living Room TV", user: { id: "user-1", name: "Ada" } });

    // The token comes again only while its answer may have been lost.
    const delivered = (await poll()).json();
    expect(delivered).toMatchObject({ status: "approved", user: { id: "user-1" } });
    expect(typeof delivered.token).toBe("string");
    expect((await poll()).json()).toEqual(delivered);

    // The TV is signed in as a device, on its own Jellyfin session.
    const bearer = { authorization: `Bearer ${delivered.token}` };
    const session = await app.inject({ method: "GET", url: "/api/v1/auth/session", headers: bearer });
    expect(session.json()).toMatchObject({ authenticated: true, kind: "device", user: { id: "user-1" } });
    const expiresInDays = (Date.parse(session.json().expiresAt) - Date.now()) / 86_400_000;
    expect(expiresInDays).toBeGreaterThan(170);

    // Even an administrator's TV does no admin work, can't pair or manage devices,
    // and can't change the account's password.
    expect((await app.inject({ method: "GET", url: "/api/v1/profiles", headers: bearer })).statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url: "/api/v1/tv/devices", headers: bearer })).statusCode).toBe(403);
    const password = await app.inject({
      method: "POST",
      url: "/api/v1/auth/profile-password",
      headers: bearer,
      payload: { currentPassword: "secret", newPassword: "a-new-long-password" },
    });
    expect(password.statusCode).toBe(403);
    expect(password.json().error.code).toBe("forbidden");

    // The dashboard lists it, and revoking it signs it out of Jellyfin and churn.
    const listed = await app.inject({ method: "GET", url: "/api/tv/devices", headers: { cookie } });
    expect(listed.json().devices).toHaveLength(1);
    const deviceId = listed.json().devices[0].id;
    const revoked = await app.inject({ method: "DELETE", url: `/api/tv/devices/${deviceId}`, headers: { cookie } });
    expect(revoked.statusCode).toBe(204);
    expect(jellyfin.loggedOut).toContain(`device-token-for-QC1`);
    const after = await app.inject({ method: "GET", url: "/api/v1/library", headers: bearer });
    expect(after.statusCode).toBe(401);
    expect(after.json().error.code).toBe("device_not_paired");

    // The browser that approved it is still signed in.
    const browser = await app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } });
    expect(browser.json()).toMatchObject({ authenticated: true, kind: "admin" });
    await app.close();
  });

  it("lets the device's own sign-in page see which device it is, without taking its token", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const started = await startPairing(app);
    const preview = (token?: string) =>
      app.inject({
        method: "GET",
        url: `/api/tv/pair/${started.code}/preview`,
        headers: token ? { "x-churn-pair-token": token } : {},
      });
    expect((await preview(started.pollToken)).json()).toMatchObject({ deviceName: "Living Room TV", status: "pending" });
    expect((await preview("guess")).statusCode).toBe(404);
    expect((await preview()).statusCode).toBe(404);

    // Signed in with a passkey on that page, the person approves; looking again
    // leaves the token for the device.
    const cookie = await signIn(app);
    await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve`, headers: { cookie } });
    expect((await preview(started.pollToken)).json()).toMatchObject({ status: "approved" });
    const delivered = await app.inject({
      method: "GET",
      url: `/api/tv/pair/${started.code}`,
      headers: { "x-churn-pair-token": started.pollToken },
    });
    expect(delivered.json()).toMatchObject({ status: "approved" });
    expect(typeof delivered.json().token).toBe("string");
    await app.close();
  });

  it("lets a paired phone see a waiting TV and sign it in, as its person", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);

    // The phone was paired once, from the dashboard.
    const phoneToken = await pairFromDashboard(app, cookie, "Ada's iPhone", "phone");
    const bearer = { authorization: `Bearer ${phoneToken}` };
    const waiting = () => app.inject({ method: "GET", url: "/api/v1/tv/pairings/waiting", headers: bearer });
    expect((await waiting()).json()).toEqual({ pairings: [] });

    // A TV starts signing in; the phone sees it, by name and code.
    const tv = await startPairing(app, "Living Room TV");
    const listed = (await waiting()).json().pairings;
    expect(listed).toEqual([{ code: tv.code, deviceName: "Living Room TV", expiresAt: expect.any(String) }]);

    // The phone approves it; the TV gets a token of its own, for the same person.
    const approved = await app.inject({ method: "POST", url: `/api/v1/tv/pair/${tv.code}/approve`, headers: bearer });
    expect(approved.statusCode).toBe(200);
    expect(approved.json().device).toMatchObject({ name: "Living Room TV", user: { id: "user-1" } });
    const delivered = (
      await app.inject({ method: "GET", url: `/api/tv/pair/${tv.code}`, headers: { "x-churn-pair-token": tv.pollToken } })
    ).json();
    expect(delivered).toMatchObject({ status: "approved", user: { id: "user-1" } });
    expect(delivered.token).not.toBe(phoneToken);
    expect((await waiting()).json()).toEqual({ pairings: [] });

    // Declining from the phone tells the TV.
    const other = await startPairing(app, "Den TV");
    expect((await app.inject({ method: "POST", url: `/api/v1/tv/pair/${other.code}/deny`, headers: bearer })).statusCode).toBe(204);
    expect((await waiting()).json()).toEqual({ pairings: [] });

    // Signed out, nobody sees what is waiting.
    expect((await app.inject({ method: "GET", url: "/api/v1/tv/pairings/waiting" })).statusCode).toBe(401);

    // Revoking the phone revokes the TV it signed in.
    const devices = (await app.inject({ method: "GET", url: "/api/tv/devices", headers: { cookie } })).json().devices;
    const phoneId = devices.find((device: { name: string }) => device.name === "Ada's iPhone").id;
    await app.inject({ method: "DELETE", url: `/api/tv/devices/${phoneId}`, headers: { cookie } });
    const tvAfter = await app.inject({
      method: "GET",
      url: "/api/v1/library",
      headers: { authorization: `Bearer ${delivered.token}` },
    });
    expect(tvAfter.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/tv/devices", headers: { cookie } })).json().devices).toEqual([]);
    await app.close();
  });

  it("never lets a TV, or a device paired before kinds, sign in another device", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    // A TV, and a phone paired before devices said what they were.
    const tv = await pairFromDashboard(app, cookie, "Bedroom TV", "tv");
    const legacy = app.sessionStore.create({ id: "user-1", name: "Ada", isAdmin: true }, "jellyfin-token", {
      kind: "device",
      deviceId: "old-phone",
      deviceName: "Ada's old iPhone",
    }).cookieValue;
    expect(app.sessionStore.listDevices().find((record) => record.deviceId === "old-phone")?.deviceKind).toBeUndefined();
    for (const token of [tv, legacy]) {
      const bearer = { authorization: `Bearer ${token}` };
      const waiting = await startPairing(app, "Den TV");
      expect((await app.inject({ method: "GET", url: "/api/v1/tv/pairings/waiting", headers: bearer })).statusCode).toBe(403);
      for (const action of ["approve", "deny"]) {
        const refused = await app.inject({ method: "POST", url: `/api/v1/tv/pair/${waiting.code}/${action}`, headers: bearer });
        expect(refused.statusCode).toBe(403);
      }
    }
    const badKind = await app.inject({
      method: "POST",
      url: "/api/v1/tv/pair/start",
      payload: { deviceName: "Fridge", deviceKind: "fridge" },
    });
    expect(badKind.statusCode).toBe(400);
    const badAsk = await app.inject({
      method: "POST",
      url: "/api/v1/tv/pair/start",
      payload: { deviceName: "Mac", deviceKind: "computer", askPhones: "yes" },
    });
    expect(badAsk.statusCode).toBe(400);
    await app.close();
  });

  it.each([
    { name: "the phone approving it is removed", end: "removed" },
    { name: "its code runs out", end: "expired" },
    { name: "the browser approving it signs out", end: "signed out" },
    { name: "the phone that made its link is removed", end: "link" },
  ])("signs nothing in when $name while Jellyfin is answering", async ({ end }) => {
    const fake = installJellyfin();
    const realNow = Date.now;
    let later = 0;
    // Before the server is built, which keeps the clock it starts with.
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + later);
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const phone = { authorization: `Bearer ${await pairFromDashboard(app, cookie, "Ada's iPhone", "phone")}` };
    const tv = await startPairing(app);
    const link = (await app.inject({ method: "POST", url: "/api/tv/invites", headers: phone })).json() as { pass: string };
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await answer(input, init);
      if (String(input).endsWith("/Users/AuthenticateWithQuickConnect")) {
        if (end === "expired") later = 60 * 60_000;
        else if (end === "signed out") app.sessionStore.destroy(decodeURIComponent(cookie.slice(cookie.indexOf("=") + 1)));
        else app.sessionStore.destroyDevice(app.sessionStore.listDevices()[0]!.deviceId);
      }
      return response;
    });
    try {
      const refused = await app.inject(end === "link"
        ? {
            method: "POST",
            url: `/api/tv/pair/${tv.code}/use-invite`,
            headers: { "x-churn-pair-token": tv.pollToken },
            payload: { pass: link.pass },
          }
        : {
            method: "POST",
            url: `/api/tv/pair/${tv.code}/approve`,
            headers: end === "signed out" ? { cookie } : phone,
          });
      expect(refused.statusCode).toBe(404);
      const left = end === "removed" || end === "link" ? [] : ["Ada's iPhone"];
      expect(app.sessionStore.listDevices().map((one) => one.deviceName)).toEqual(left);
      // The session Jellyfin had just made is ended too.
      expect(fake.loggedOut).toEqual(["device-token-for-QC2"]);
    } finally {
      clock.mockRestore();
    }
    await app.close();
  });

  it("tells the TV when pairing is denied", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const started = await startPairing(app);
    const denied = await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/deny`, headers: { cookie } });
    expect(denied.statusCode).toBe(204);
    const again = await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve`, headers: { cookie } });
    expect(again.json().error.code).toBe("pairing_already_decided");
    const poll = () =>
      app.inject({
        method: "GET",
        url: `/api/tv/pair/${started.code}`,
        headers: { "x-churn-pair-token": started.pollToken },
      });
    expect((await poll()).json()).toEqual({ status: "denied" });
    expect((await poll()).statusCode).toBe(404);
    await app.close();
  });

  it("keeps the code to itself: wrong tokens, unknown codes and signed-out approvals are refused", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const started = await startPairing(app);
    const wrongToken = await app.inject({
      method: "GET",
      url: `/api/tv/pair/${started.code}`,
      headers: { "x-churn-pair-token": "guess" },
    });
    expect(wrongToken.statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/api/tv/pair/${started.code}` })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve` })).statusCode).toBe(401);
    const cookie = await signIn(app);
    const unknown = await app.inject({ method: "GET", url: "/api/tv/pair/ZZZZZZ/details", headers: { cookie } });
    expect(unknown.json().error.code).toBe("pairing_not_found");
    await app.close();
  });

  it("asks for a name, explains when Quick Connect is off, and limits how often pairing starts", async () => {
    const jellyfin = installJellyfin();
    const app = await buildServer(makeConfig());
    const nameless = await app.inject({ method: "POST", url: "/api/tv/pair/start", payload: { deviceName: " " } });
    expect(nameless.json().error.code).toBe("invalid_request");

    jellyfin.quickConnectEnabled = false;
    const off = await app.inject({ method: "POST", url: "/api/tv/pair/start", payload: { deviceName: "TV" } });
    expect(off.statusCode).toBe(409);
    expect(off.json().error.code).toBe("quick_connect_disabled");

    jellyfin.quickConnectEnabled = true;
    let last = 0;
    for (let index = 0; index < 20; index += 1) {
      last = (await app.inject({ method: "POST", url: "/api/tv/pair/start", payload: { deviceName: "TV" } })).statusCode;
    }
    expect(last).toBe(429);
    await app.close();
  });

  it("lets a TV sign itself out without touching anyone else's session", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const started = await startPairing(app);
    await app.inject({ method: "POST", url: `/api/tv/pair/${started.code}/approve`, headers: { cookie } });
    const { token } = (
      await app.inject({
        method: "GET",
        url: `/api/tv/pair/${started.code}`,
        headers: { "x-churn-pair-token": started.pollToken },
      })
    ).json();
    const bearer = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: "POST", url: "/api/v1/auth/logout", headers: bearer })).statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: bearer })).json()).toEqual({
      authenticated: false,
    });
    expect((await app.inject({ method: "GET", url: "/api/auth/session", headers: { cookie } })).json()).toMatchObject({
      authenticated: true,
    });
    await app.close();
  });
});

describe("device invites", () => {
  async function invite(app: Awaited<ReturnType<typeof buildServer>>, headers: Record<string, string>) {
    const response = await app.inject({ method: "POST", url: "/api/v1/tv/invites", headers });
    expect(response.statusCode).toBe(200);
    return response.json() as { id: string; pass: string; path: string; expiresAt: string };
  }
  const use = (app: Awaited<ReturnType<typeof buildServer>>, started: { code: string; pollToken: string }, pass: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/tv/pair/${started.code}/use-invite`,
      headers: { "x-churn-pair-token": started.pollToken },
      payload: { pass },
    });

  it("sign in one new phone as the person who made it, with nothing to approve", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const mac = { authorization: `Bearer ${await pairFromDashboard(app, await signIn(app), "Ada's Mac", "computer")}` };
    const made = await invite(app, mac);
    expect(made.path).toBe(`/#/get?pass=${made.pass}`);
    const status = () => app.inject({ method: "GET", url: `/api/v1/tv/invites/${made.id}`, headers: mac });
    expect((await status()).json()).toEqual({ status: "waiting" });

    const phone = await startPairing(app, "Ada's iPhone", "phone");
    expect((await use(app, phone, made.pass)).statusCode).toBe(204);
    const delivered = await app.inject({
      method: "GET",
      url: `/api/v1/tv/pair/${phone.code}`,
      headers: { "x-churn-pair-token": phone.pollToken },
    });
    expect(delivered.json()).toMatchObject({ status: "approved", user: { name: "Ada" } });
    expect((await status()).json()).toEqual({ status: "used", deviceName: "Ada's iPhone" });

    // Once only.
    const second = await startPairing(app, "Somebody's iPhone", "phone");
    expect((await use(app, second, made.pass)).statusCode).toBe(404);
    await app.close();
  });

  it("let in only one of two phones trying at the same moment", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const made = await invite(app, { cookie: await signIn(app) });
    const phones = [await startPairing(app, "One", "phone"), await startPairing(app, "Two", "phone")];
    const codes = (await Promise.all(phones.map((phone) => use(app, phone, made.pass)))).map((one) => one.statusCode);
    expect(codes.sort()).toEqual([204, 404]);
    await app.close();
  });

  it("stop working when the person who made it signs out, and need the device's own token", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const made = await invite(app, { cookie });
    const phone = await startPairing(app, "Ada's iPhone", "phone");
    expect((await use(app, { ...phone, pollToken: "not-it" }, made.pass)).statusCode).toBe(404);
    expect((await use(app, phone, "made-up")).statusCode).toBe(404);
    await app.inject({ method: "POST", url: "/api/auth/logout", headers: { cookie } });
    expect((await use(app, phone, made.pass)).statusCode).toBe(404);
    await app.close();
  });

  it("can't be made by a TV or a stranger, or followed by someone else's device", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const tv = { authorization: `Bearer ${await pairFromDashboard(app, cookie, "TV", "tv")}` };
    expect((await app.inject({ method: "POST", url: "/api/tv/invites", headers: tv })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/api/tv/invites" })).statusCode).toBe(401);
    const made = await invite(app, { cookie });
    const other = { authorization: `Bearer ${await pairFromDashboard(app, cookie, "Phone", "phone")}` };
    expect((await app.inject({ method: "GET", url: `/api/tv/invites/${made.id}`, headers: other })).statusCode).toBe(404);
    await app.close();
  });

  it("say where the app is only when that is Apple's own site", async () => {
    installJellyfin();
    const app = await buildServer({ ...makeConfig(), appLink: "https://testflight.apple.com/join/abc" });
    expect((await app.inject({ method: "GET", url: "/api/v1/meta" })).json().appLink).toBe("https://testflight.apple.com/join/abc");
    await app.close();
    const link = (value: string) => loadConfig({ readDotEnv: false, env: { CHURN_APP_LINK: value } }).appLink;
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(link("https://testflight.apple.com/join/abc")).toBe("https://testflight.apple.com/join/abc");
    expect(link("https://testflight.apple.com.evil.test/join/abc")).toBeUndefined();
    expect(link("javascript:alert(1)")).toBeUndefined();
  });

  it("are limited per person, dropping used ones first and never anyone else's", () => {
    const store = createDeviceInviteStore();
    const ada = { madeBy: "mac" };
    const other = store.create({ madeBy: "phone" });
    const first = store.create(ada);
    const second = store.create(ada);
    store.take(second.pass);
    for (let made = 2; made < 21; made += 1) store.create(ada);
    expect(store.get(second.invite.id)).toBeUndefined();
    expect(store.get(first.invite.id)).toBeDefined();
    store.create(ada);
    expect(store.get(first.invite.id)).toBeUndefined();
    expect(store.get(other.invite.id)).toBeDefined();
  });

  it("expire, and work again when the device couldn't be signed in", () => {
    let now = 1_000;
    const store = createDeviceInviteStore({ now: () => now, ttlMs: 60_000 });
    const { invite: made, pass } = store.create({ madeBy: "mac" });
    expect(store.take(pass)).toBe(made);
    expect(store.take(pass)).toBeUndefined();
    store.giveBack(made);
    expect(store.take(pass)).toBe(made);
    store.giveBack(made);
    now += 60_000;
    expect(store.take(pass)).toBeUndefined();
  });
});

describe("devices for the rest of the household", () => {
  type App = Awaited<ReturnType<typeof buildServer>>;
  const mac = async (app: App) => ({
    authorization: `Bearer ${await pairFromDashboard(app, await signIn(app), "Ada's Mac", "computer")}`,
  });
  const add = (app: App, headers: Record<string, string>, name: string) =>
    app.inject({ method: "POST", url: "/api/v1/tv/people", headers, payload: { name } });
  const approve = (app: App, headers: Record<string, string>, code: string, personId: string) =>
    app.inject({ method: "POST", url: `/api/v1/tv/pair/${code}/approve`, headers, payload: { personId } });
  const invite = (app: App, headers: Record<string, string>, personId: string) =>
    app.inject({ method: "POST", url: "/api/v1/tv/invites", headers, payload: { personId } });
  const use = (app: App, started: { code: string; pollToken: string }, pass: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/tv/pair/${started.code}/use-invite`,
      headers: { "x-churn-pair-token": started.pollToken },
      payload: { pass },
    });
  const collect = async (app: App, started: { code: string; pollToken: string }) =>
    (await app.inject({
      method: "GET",
      url: `/api/v1/tv/pair/${started.code}`,
      headers: { "x-churn-pair-token": started.pollToken },
    })).json();

  it("are signed in as someone new, who only needed a name", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const head = await mac(app);
    const people = () => app.inject({ method: "GET", url: "/api/v1/tv/people", headers: head });
    expect((await people()).json()).toEqual({ people: [] });
    const sam = (await add(app, head, " Sam ")).json();
    expect(sam.name).toBe("Sam");
    expect((await people()).json()).toEqual({ people: [sam] });
    expect((await add(app, head, "sam")).statusCode).toBe(409);
    expect((await add(app, head, "Ada")).statusCode).toBe(409);
    expect((await add(app, head, "  ")).statusCode).toBe(400);

    const phone = await startPairing(app, "Sam's iPhone", "phone");
    expect((await approve(app, head, phone.code, sam.id)).json()).toMatchObject({ device: { user: { name: "Sam" } } });
    const delivered = await collect(app, phone);
    expect(delivered.user).toMatchObject({ name: "Sam", isAdmin: false });
    const session = await app.inject({
      method: "GET", url: "/api/auth/session", headers: { authorization: `Bearer ${delivered.token}` },
    });
    expect(session.json()).toMatchObject({ authenticated: true, user: { name: "Sam", isAdmin: false } });
    await app.close();
  });

  it("are only for whoever set Churn up to sign in, and never as another administrator", async () => {
    const fake = installJellyfin();
    const app = await buildServer(makeConfig());
    const head = await mac(app);
    const sam = (await add(app, head, "Sam")).json();
    const grace = (await add(app, head, "Grace")).json();
    const phone = await startPairing(app, "Sam's iPhone", "phone");
    await approve(app, head, phone.code, sam.id);
    const samsPhone = { authorization: `Bearer ${(await collect(app, phone)).token}` };

    const waiting = await startPairing(app, "iPad", "phone");
    expect((await app.inject({ method: "GET", url: "/api/v1/tv/people", headers: samsPhone })).statusCode).toBe(403);
    expect((await add(app, samsPhone, "Mallory")).statusCode).toBe(403);
    expect((await approve(app, samsPhone, waiting.code, grace.id)).statusCode).toBe(403);
    expect((await invite(app, samsPhone, grace.id)).statusCode).toBe(403);
    expect((await approve(app, head, waiting.code, "nobody")).statusCode).toBe(404);

    const inJellyfin = [...fake.users.values()].find((user) => user.Name === "Grace")!;
    inJellyfin.Policy = { IsAdministrator: true };
    expect((await approve(app, head, waiting.code, grace.id)).statusCode).toBe(403);
    expect(await collect(app, waiting)).toEqual({ status: "pending" });
    expect(fake.loggedOut).toHaveLength(1);
    await app.close();
  });

  it("can no longer be signed in by someone who stopped running Churn", async () => {
    const fake = installJellyfin();
    const app = await buildServer(makeConfig());
    const head = await mac(app);
    const sam = (await add(app, head, "Sam")).json();
    const made = (await invite(app, head, sam.id)).json();
    // Their paired Mac still remembers them as an administrator.
    fake.users.set(admin.Id, { ...admin, Policy: { IsAdministrator: false } });
    const phone = await startPairing(app, "iPhone", "phone");
    expect((await app.inject({ method: "GET", url: "/api/v1/tv/people", headers: head })).statusCode).toBe(403);
    expect((await add(app, head, "Robin")).statusCode).toBe(403);
    expect((await approve(app, head, phone.code, sam.id)).statusCode).toBe(403);
    expect((await invite(app, head, sam.id)).statusCode).toBe(403);
    expect((await use(app, phone, made.pass)).statusCode).toBe(404);
    expect(await collect(app, phone)).toEqual({ status: "pending" });
    await app.close();
  });

  it("stop being invited by a link in use when their PIN is reset", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const head = await mac(app);
    const sam = (await add(app, head, "Sam")).json();
    const made = (await invite(app, head, sam.id)).json();
    const phone = await startPairing(app, "iPhone", "phone");
    const answer = globalThis.fetch;
    let reset: number | undefined;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await answer(input, init);
      if (reset === undefined && new URL(String(input)).pathname === "/Users") {
        reset = 0;
        reset = (await app.inject({ method: "POST", url: `/api/profiles/${sam.id}/pin`, headers: { cookie } })).statusCode;
      }
      return response;
    });
    const refused = await use(app, phone, made.pass);
    expect([reset, refused.statusCode]).toEqual([200, 404]);
    expect(await collect(app, phone)).toEqual({ status: "pending" });
    await app.close();
  });

  it("stop being invited by a link made before their PIN was reset", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const cookie = await signIn(app);
    const sam = (await add(app, { cookie }, "Sam")).json();
    const made = (await invite(app, { cookie }, sam.id)).json();
    expect((await app.inject({ method: "POST", url: `/api/v1/profiles/${sam.id}/pin`, headers: { cookie } })).statusCode).toBe(200);
    expect((await use(app, await startPairing(app, "iPhone", "phone"), made.pass)).statusCode).toBe(404);
    await app.close();
  });

  it("can be invited by a link that greets them, works once and survives a restart", async () => {
    installJellyfin();
    const config = makeConfig();
    let app = await buildServer(config);
    const head = await mac(app);
    const sam = (await add(app, head, "Zoë O\u2019Neil")).json();
    const made = (await invite(app, head, sam.id)).json();
    expect(made.path).toBe(`/#/get?pass=${made.pass}&for=Zo%C3%AB%20O'Neil`);
    expect(Date.parse(made.expiresAt) - Date.now()).toBeGreaterThan(2 * 24 * 60 * 60 * 1000);
    await app.close();

    app = await buildServer(config);
    const phone = await startPairing(app, "iPhone", "phone");
    expect((await use(app, phone, made.pass)).statusCode).toBe(204);
    expect((await collect(app, phone)).user.name).toBe("Zoë O'Neil");
    const status = await app.inject({ method: "GET", url: `/api/v1/tv/invites/${made.id}`, headers: head });
    expect(status.json()).toEqual({ status: "used", deviceName: "iPhone" });
    await app.close();

    app = await buildServer(config);
    expect((await use(app, await startPairing(app, "Another", "phone"), made.pass)).statusCode).toBe(404);
    await app.close();
  });

  it("stop being invited by an older link, or once the person is gone", async () => {
    installJellyfin();
    const config = makeConfig();
    const app = await buildServer(config);
    const cookie = await signIn(app);
    const sam = (await add(app, { cookie }, "Sam")).json();
    const first = (await invite(app, { cookie }, sam.id)).json();
    const second = (await invite(app, { cookie }, sam.id)).json();
    const phone = await startPairing(app, "iPhone", "phone");
    expect((await use(app, phone, first.pass)).statusCode).toBe(404);
    // Only the newer one is kept, and not the pass itself.
    const kept = JSON.parse(readFileSync(path.join(config.stateDir, "device-invites.json"), "utf8")) as { id: string; passHash: string }[];
    expect(kept.map((one) => one.id)).toEqual([second.id]);
    expect(kept[0]!.passHash).toBe(createHash("sha256").update(second.pass).digest("hex"));
    app.sessionStore.deleteProfile(sam.id);
    expect((await use(app, phone, second.pass)).statusCode).toBe(404);
    await app.close();
  });

  it("says a name can't be used, rather than that somebody has it", async () => {
    installJellyfin();
    const app = await buildServer(makeConfig());
    const head = await mac(app);
    for (const name of ["Sam & Co", "Sam/Alex", "Sam \u{1F600}"]) {
      const refused = await add(app, head, name);
      expect([refused.statusCode, refused.json().error.code]).toEqual([400, "invalid_name"]);
    }
    await app.close();
  });

  it.each([
    { name: "is removed", code: "person_not_found" },
    { name: "gets a new PIN", code: "pairing_not_found" },
  ])("signs nobody in when the person $name while Jellyfin is answering", async ({ name, code }) => {
    const fake = installJellyfin();
    const app = await buildServer(makeConfig());
    const head = await mac(app);
    const sam = (await add(app, head, "Sam")).json();
    const phone = await startPairing(app, "iPhone", "phone");
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await answer(input, init);
      if (String(input).endsWith("/Users/AuthenticateWithQuickConnect")) {
        if (name === "is removed") app.sessionStore.deleteProfile(sam.id);
        else app.sessionStore.setProfilePin(sam.id, "a-new-pin");
      }
      return response;
    });
    const refused = await approve(app, head, phone.code, sam.id);
    expect([refused.statusCode, refused.json().error.code]).toEqual([404, code]);
    expect(await collect(app, phone)).toEqual({ status: "pending" });
    expect(fake.loggedOut).toHaveLength(1);
    await app.close();
  });
});

describe("links to other people", () => {
  it("never brings back a link that was stopped while it was being used", () => {
    const store = createDeviceInviteStore();
    const { pass } = store.create({ madeBy: "mac", personId: "sam" });
    const taken = store.take(pass)!;
    store.revokeForPerson("sam");
    store.giveBack(taken);
    expect(store.take(pass)).toBeUndefined();
  });

  it("never brings back a link that was replaced while it was being used", () => {
    const store = createDeviceInviteStore();
    const old = store.create({ madeBy: "mac", personId: "sam" });
    const using = store.take(old.pass)!;
    const fresh = store.create({ madeBy: "mac", personId: "sam" });
    store.giveBack(using);
    expect(store.take(old.pass)).toBeUndefined();
    // On its own, a link that came to nothing works again.
    store.giveBack(store.take(fresh.pass)!);
    expect(store.take(fresh.pass)).toBeDefined();
  });

  it("run out after three days, and are gone if a restart cut them short", () => {
    let now = 0;
    const stateDir = mkdtempSync(path.join(tmpdir(), "churn-invites-"));
    const store = createDeviceInviteStore({ now: () => now, stateDir });
    const late = store.create({ madeBy: "mac", personId: "sam" });
    const cut = store.create({ madeBy: "mac", personId: "alex" });
    store.take(cut.pass);
    const restarted = createDeviceInviteStore({ now: () => now, stateDir });
    expect(restarted.get(cut.invite.id)).toBeUndefined();
    now = 3 * 24 * 60 * 60 * 1000 - 1;
    expect(restarted.get(late.invite.id)).toBeDefined();
    now += 1;
    expect(restarted.take(late.pass)).toBeUndefined();
  });
});

describe("device sessions", () => {
  it("outlive browser sessions and survive a restart with their name", async () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "churn-device-sessions-"));
    let now = 0;
    const options = { ttlMs: 1_000, deviceTtlMs: 10_000, stateDir, now: () => now, sweepIntervalMs: 0, flushDebounceMs: 0 };
    const store = createMemorySessionStore(options);
    const user = { id: "u", name: "Ada", isAdmin: false };
    const browser = store.create(user, "t1");
    const device = store.create(user, "t2", {
      kind: "device",
      deviceId: "tv-1",
      deviceName: "Den TV",
      deviceKind: "tv",
      approvedBy: "phone-1",
    });
    await store.flush();
    store.close();

    now = 5_000;
    const reloaded = createMemorySessionStore(options);
    expect(reloaded.get(browser.cookieValue)).toBeUndefined();
    expect(reloaded.get(device.cookieValue)).toMatchObject({
      kind: "device",
      deviceName: "Den TV",
      deviceKind: "tv",
      approvedBy: "phone-1",
    });
    expect(reloaded.listDevices().map((record) => record.deviceId)).toEqual(["tv-1"]);
    expect(reloaded.destroyDevice("tv-1")).toBeDefined();
    expect(reloaded.get(device.cookieValue)).toBeUndefined();
    reloaded.close();
  });
});
