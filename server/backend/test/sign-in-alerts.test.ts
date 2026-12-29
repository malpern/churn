import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ApnsRequest, ApnsResult, ApnsSender } from "../src/apns.js";
import type { AppConfig } from "../src/config.js";
import { buildServer as buildUncheckedServer } from "../src/server.js";
import { createSignInAlertSender, createSignInAlertStore } from "../src/sign-in-alerts.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
const buildServer: typeof buildUncheckedServer = (config, options = {}) =>
  buildUncheckedServer(config, { ...options, onResponse: contract.check });

afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

const TOKEN = "0aff007b".repeat(8);
const OTHER_TOKEN = "11223344".repeat(8);

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "churn-sign-in-alerts-"));
}

/** An APNs that records every push and answers from a script. */
class FakeApns implements ApnsSender {
  requests: ApnsRequest[] = [];
  answers: Array<ApnsResult | Error> = [];

  async send(request: ApnsRequest): Promise<ApnsResult> {
    this.requests.push(request);
    const answer = this.answers.shift() ?? { status: 200 };
    if (answer instanceof Error) throw answer;
    return answer;
  }

  close(): void {}
}

/** A Jellyfin that only starts Quick Connect, which is all starting a pairing needs. */
function installJellyfin(): void {
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (url.pathname === "/QuickConnect/Enabled") return json(true);
      if (url.pathname === "/QuickConnect/Initiate") {
        next += 1;
        return json({ Code: `QC${next}`, Secret: `secret-${next}`, Authenticated: false });
      }
      return new Response("{}", { status: 404 });
    }),
  );
}

function makeConfig(apns: boolean): AppConfig {
  const serverDir = tempDir();
  const key = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" });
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
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096", apiKey: "jellyfin-key" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" },
    prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
    ...(apns ? { apns: { key: key.toString(), keyId: "KEY1234567", teamId: "TEAM123456" } } : {}),
  } as unknown as AppConfig;
}

async function serverFor(apns: FakeApns | undefined) {
  installJellyfin();
  const app = await buildServer(makeConfig(apns !== undefined), apns ? { liveActivity: { sender: apns } } : {});
  const user = { id: "user-1", name: "Ada", isAdmin: false };
  const session = (deviceId: string, deviceKind?: "tv" | "phone" | "computer") => ({
    authorization: `Bearer ${
      app.sessionStore.create(user, "jellyfin-token", {
        kind: "device",
        deviceId,
        deviceName: deviceId,
        ...(deviceKind ? { deviceKind } : {}),
      }).cookieValue
    }`,
  });
  return { app, session };
}

const body = { token: TOKEN, environment: "production", bundleId: "com.malpern.churn" };

describe("ready alerts", () => {
  it("let a paired app claim what it announces itself", async () => {
    const { app, session } = await serverFor(new FakeApns());
    const phone = session("phone-1", "phone");
    expect((await app.inject({ method: "GET", url: "/api/v1/meta" })).json().features).toContain("ready-alerts");
    const registered = await app.inject({ method: "POST", url: "/api/v1/sign-in-alerts", headers: phone, payload: { ...body, ready: true } });
    expect(registered.statusCode).toBe(204);
    const claim = (keys: unknown) =>
      app.inject({ method: "POST", url: "/api/v1/ready-alerts/claim", headers: phone, payload: { keys } });
    expect((await claim(["movie:1", "series:2"])).json()).toEqual({ keys: ["movie:1", "series:2"] });
    expect((await claim(["movie:1", "movie:3"])).json()).toEqual({ keys: ["movie:3"] });
    expect((await claim(["../etc"])).statusCode).toBe(400);
    expect((await claim("movie:1")).statusCode).toBe(400);
    const retry = (claimIds:unknown) => app.inject({method:"POST",url:"/api/v1/ready-alerts/claim",headers:phone,
      payload:{keys:["movie:4"],claimIds}});
    const ids=["f276f860-3e21-456c-a263-5436ab459327"];
    expect((await retry(ids)).json()).toEqual({keys:["movie:4"]});
    expect((await retry(ids)).json()).toEqual({keys:["movie:4"]});
    expect((await retry([])).statusCode).toBe(400);
    expect((await retry(["bad"])).statusCode).toBe(400);
    expect((await app.inject({method:"POST",url:"/api/v1/ready-alerts/claim",headers:phone,payload:{keys:["movie:4","movie:4"],claimIds:[...ids,...ids]}})).json()).toEqual({keys:["movie:4"]});
    await app.close();
  });

  it("answer 501 without an APNs key", async () => {
    const { app, session } = await serverFor(undefined);
    const answer = await app.inject({
      method: "POST", url: "/api/v1/ready-alerts/claim", headers: session("phone-1", "phone"), payload: { keys: [] },
    });
    expect(answer.statusCode).toBe(501);
    await app.close();
  });
});

describe("sign-in alerts", () => {
  it("tell a registered phone when a TV starts signing in", async () => {
    const apns = new FakeApns();
    const { app, session } = await serverFor(apns);
    const phone = session("phone-1", "phone");
    const meta = await app.inject({ method: "GET", url: "/api/v1/meta" });
    expect(meta.json().features).toContain("sign-in-alerts");
    const registered = await app.inject({ method: "POST", url: "/api/v1/sign-in-alerts", headers: phone, payload: body });
    expect(registered.statusCode).toBe(204);

    const started = await app.inject({ method: "POST", url: "/api/v1/tv/pair/start", payload: { deviceName: "Living Room TV" } });
    const code = started.json().code as string;
    await vi.waitFor(() => expect(apns.requests).toHaveLength(1));
    const push = apns.requests[0]!;
    expect(push.token).toBe(TOKEN);
    expect(push.environment).toBe("production");
    expect(push.headers).toMatchObject({
      "apns-push-type": "alert",
      "apns-topic": "com.malpern.churn",
      "apns-priority": "10",
      "apns-collapse-id": `churn-sign-in-${code}`,
    });
    expect(push.payload).toMatchObject({
      aps: { alert: { title: "Sign in Living Room TV?" }, "thread-id": "churn-sign-in", category: "CHURN_SIGN_IN" },
      churnSignIn: { code, deviceName: "Living Room TV" },
    });

    // A phone or computer signing itself in with a passkey alerts nobody.
    await app.inject({ method: "POST", url: "/api/v1/tv/pair/start", payload: { deviceName: "Sam's iPhone", deviceKind: "phone" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(apns.requests).toHaveLength(1);
    expect(push.payload).toMatchObject({ aps: { alert: { body: `Allow it only if your TV shows the code ${code}. It will sign in as Ada.` } } });

    // A Mac whose person chose to sign it in from their iPhone asks too.
    const mac = await app.inject({
      method: "POST",
      url: "/api/v1/tv/pair/start",
      payload: { deviceName: "Churn on Sam's Mac", deviceKind: "computer", askPhones: true },
    });
    const macCode = mac.json().code as string;
    await vi.waitFor(() => expect(apns.requests).toHaveLength(2));
    expect(apns.requests[1]!.payload).toMatchObject({
      aps: { alert: { title: "Sign in Churn on Sam's Mac?", body: `Allow it only if your screen shows the code ${macCode}. It will sign in as Ada.` } },
      churnSignIn: { code: macCode, deviceName: "Churn on Sam's Mac" },
    });
    await app.close();
  });

  it("only take a phone or computer, and only with APNs set up", async () => {
    const { app, session } = await serverFor(new FakeApns());
    for (const headers of [session("tv-1", "tv"), session("old-phone")]) {
      const refused = await app.inject({ method: "POST", url: "/api/v1/sign-in-alerts", headers, payload: body });
      expect(refused.statusCode).toBe(403);
    }
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/sign-in-alerts",
      headers: session("mac-1", "computer"),
      payload: { ...body, token: "not-hex" },
    });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/sign-in-alerts", payload: body })).statusCode).toBe(401);
    await app.close();

    const without = await serverFor(undefined);
    const meta = await without.app.inject({ method: "GET", url: "/api/v1/meta" });
    expect(meta.json().features).not.toContain("sign-in-alerts");
    const unavailable = await without.app.inject({
      method: "POST",
      url: "/api/v1/sign-in-alerts",
      headers: without.session("phone-1", "phone"),
      payload: body,
    });
    expect(unavailable.statusCode).toBe(501);
    // Signing in a TV still works without APNs.
    const started = await without.app.inject({ method: "POST", url: "/api/v1/tv/pair/start", payload: { deviceName: "TV" } });
    expect(started.statusCode).toBe(200);
    await without.app.close();
  });

  it("stop after the phone unregisters", async () => {
    const apns = new FakeApns();
    const { app, session } = await serverFor(apns);
    const phone = session("phone-1", "phone");
    await app.inject({ method: "POST", url: "/api/v1/sign-in-alerts", headers: phone, payload: body });
    expect((await app.inject({ method: "DELETE", url: "/api/v1/sign-in-alerts", headers: phone })).statusCode).toBe(204);
    await app.inject({ method: "POST", url: "/api/v1/tv/pair/start", payload: { deviceName: "TV" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(apns.requests).toHaveLength(0);
    await app.close();
  });
});

describe("the sign-in alert sender", () => {
  const waiting = { code: "ABC123", deviceName: "Living Room TV", expiresAt: Date.UTC(2026, 11, 8, 12, 10), deviceKind: "tv" as const };
  const record = (deviceId: string, token = TOKEN) => ({
    deviceId,
    token,
    environment: "production" as const,
    bundleId: "com.malpern.churn",
    registeredAt: 1,
  });

  it("leave who a phone or computer is for to the app, when it's whoever runs Churn who is asked", async () => {
    const store = createSignInAlertStore({ stateDir: tempDir() });
    store.put(record("phone-1"));
    const apns = new FakeApns();
    const sender = createSignInAlertSender({ store, sender: apns, approver: () => ({ name: "Ada", isAdmin: true }) });
    await sender.deviceWaiting({ ...waiting, code: "PHN234", deviceKind: "phone" });
    const { aps } = apns.requests[0]!.payload as { aps: { alert: { body: string }; category?: string } };
    // No button that would sign it in as Ada, unasked.
    expect(aps.category).toBeUndefined();
    expect(aps.alert.body).toBe("If its screen shows the code PHN234, open Churn to say who it's for.");
    // A TV can't let anyone else in, so that stays one tap.
    await sender.deviceWaiting({ ...waiting, code: "TVV234", deviceKind: "tv" });
    expect(apns.requests[1]!.payload).toMatchObject({ aps: { category: "CHURN_SIGN_IN" } });
  });

  it("forgets tokens APNs says are gone, and devices that can no longer approve", async () => {
    const dir = tempDir();
    const store = createSignInAlertStore({ stateDir: dir });
    store.put(record("phone-1"));
    store.put(record("phone-2", OTHER_TOKEN));
    store.put(record("revoked"));
    const apns = new FakeApns();
    apns.answers = [{ status: 410, reason: "Unregistered" }, { status: 200 }];
    const sender = createSignInAlertSender({ store, sender: apns, approver: (deviceId) => (deviceId === "revoked" ? undefined : { name: "Ada", isAdmin: false }) });
    await sender.deviceWaiting(waiting);
    expect(apns.requests.map((request) => request.token)).toEqual([TOKEN, OTHER_TOKEN]);
    expect(apns.requests[0]!.headers["apns-expiration"]).toBe(String(Math.floor(waiting.expiresAt / 1000)));
    expect(store.list().map((entry) => entry.deviceId)).toEqual(["phone-2"]);
    // Kept 0600, and read back after a restart.
    const file = path.join(dir, "sign-in-alerts.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toHaveLength(1);
    expect(createSignInAlertStore({ stateDir: dir }).list().map((entry) => entry.deviceId)).toEqual(["phone-2"]);
  });

  it("keeps going when APNs can't be reached, and asks for a fresh provider token when told to", async () => {
    const store = createSignInAlertStore({ stateDir: tempDir() });
    store.put(record("phone-1"));
    store.put(record("phone-2", OTHER_TOKEN));
    const apns = new FakeApns();
    apns.answers = [new Error("offline"), { status: 403, reason: "ExpiredProviderToken" }];
    const reset = vi.fn();
    const warn = vi.fn();
    const sender = createSignInAlertSender({
      store,
      sender: apns,
      approver: () => ({ name: "Ada", isAdmin: false }),
      onProviderTokenRejected: reset,
      log: { info: () => {}, warn },
    });
    await sender.deviceWaiting(waiting);
    expect(apns.requests).toHaveLength(2);
    expect(reset).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(store.list()).toHaveLength(2);
  });

  it("sends at most a few alerts a minute, however many devices start signing in", async () => {
    const store = createSignInAlertStore({ stateDir: tempDir() });
    store.put(record("phone-1"));
    const apns = new FakeApns();
    let clock = 0;
    const sender = createSignInAlertSender({
      store,
      sender: apns,
      approver: () => ({ name: "Ada", isAdmin: false }),
      limit: { alerts: 2, perMs: 60_000 },
      now: () => clock,
    });
    for (const code of ["AAA111", "BBB222", "CCC333"]) await sender.deviceWaiting({ ...waiting, code });
    expect(apns.requests).toHaveLength(2);
    clock = 60_000;
    await sender.deviceWaiting({ ...waiting, code: "DDD444" });
    expect(apns.requests).toHaveLength(3);
  });

  it("keeps memory and disk the same when saving fails", () => {
    const dir = tempDir();
    const store = createSignInAlertStore({ stateDir: dir });
    store.put(record("phone-1"));
    chmodSync(dir, 0o500);
    try {
      expect(() => store.put(record("phone-2", OTHER_TOKEN))).toThrow();
      expect(() => store.remove("phone-1")).toThrow();
      expect(store.list().map((entry) => entry.deviceId)).toEqual(["phone-1"]);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});
