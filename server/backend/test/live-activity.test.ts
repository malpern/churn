import { generateKeyPairSync, verify, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApnsTokenSigner, type ApnsRequest, type ApnsResult, type ApnsSender } from "../src/apns.js";
import type { AppConfig } from "../src/config.js";
import { parseApnsCredentials } from "../src/config.js";
import {
  createLiveActivityPusher,
  createLiveActivityStore,
  type LiveActivityRegistration,
} from "../src/live-activity-push.js";
import {
  APPLE_EPOCH_OFFSET_SECONDS,
  buildLiveActivitySummary,
  contentState,
  isCloseSummary,
  secondsFromClock,
  type LiveActivitySummary,
} from "../src/live-activity-summary.js";
import { buildServer as buildUncheckedServer } from "../src/server.js";
import type { ActivityItem, ActivityResponse } from "../src/types.js";
import { createContractChecker } from "./support/api-contract-check.js";

const contract = createContractChecker();
const buildServer: typeof buildUncheckedServer = (config, options = {}) =>
  buildUncheckedServer(config, { ...options, onResponse: contract.check });

beforeEach(() => {
  // No test here may reach the network.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("network disabled in tests");
    }),
  );
});

afterEach(() => {
  contract.assertClean();
  vi.unstubAllGlobals();
});

/** A fixed clock: 2026-12-07T12:00:00Z. */
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "churn-live-activity-"));
}

function testKey(): { privatePem: string; publicPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function item(overrides: Partial<ActivityItem> & Pick<ActivityItem, "key" | "status">): ActivityItem {
  return {
    kind: "movie",
    title: overrides.key,
    queueCount: 1,
    progress: 0,
    downloadClients: ["qBittorrent"],
    protocols: ["torrent"],
    ...overrides,
  };
}

function activity(items: ActivityItem[], state: "ok" | "unreachable" = "ok"): ActivityResponse {
  return {
    checkedAt: new Date(NOW).toISOString(),
    services: [{ id: "qbittorrent", state, count: items.length }],
    items,
    total: items.length,
  };
}

describe("the Live Activity summary", () => {
  it("reads qBittorrent and Sonarr/Radarr time-left values", () => {
    expect(secondsFromClock("01:02:03")).toBe(3723);
    expect(secondsFromClock("120:00:00")).toBe(432_000);
    expect(secondsFromClock("1.02:00:00")).toBe(93_600);
    expect(secondsFromClock("soon")).toBeUndefined();
    expect(secondsFromClock(undefined)).toBeUndefined();
  });

  it("maps each download status to a stage, with the phone's keys", () => {
    const summary = buildLiveActivitySummary(
      [
        item({ key: "q1", status: "queued", kind: "series", tvdbId: 7, title: "The Bear" }),
        item({ key: "w1", status: "warning" }),
        item({ key: "i1", status: "importing", tmdbId: 3, title: "Arrival" }),
      ],
      NOW,
    );
    expect(summary).toEqual({
      items: [
        { key: "movie:3", title: "Arrival", stage: "importing", progress: 1 },
        { key: "series:7", title: "The Bear", stage: "waiting" },
        { key: "download:w1", title: "w1", stage: "waiting" },
      ],
      more: 0,
    });
  });

  it("projects finish and start times for a download", () => {
    const [downloading] = buildLiveActivitySummary(
      [item({ key: "d", status: "downloading", tmdbId: 1, progress: 25, timeLeft: "00:30:00" })],
      NOW,
    ).items;
    expect(downloading).toEqual({
      key: "movie:1",
      title: "d",
      stage: "downloading",
      progress: 0.25,
      finishes: NOW + 1_800_000,
      // At 25% with 30 minutes left, it started 10 minutes ago at this pace.
      started: NOW - 600_000,
    });
  });

  it("clamps progress and leaves out times it can't know", () => {
    const items = buildLiveActivitySummary(
      [
        item({ key: "over", status: "downloading", progress: 140, timeLeft: "00:00:10" }),
        item({ key: "zero", status: "downloading", progress: 0, timeLeft: "00:10:00" }),
        item({ key: "none", status: "downloading", progress: 50 }),
      ],
      NOW,
    ).items;
    const byKey = Object.fromEntries(items.map((entry) => [entry.key, entry]));
    expect(byKey["download:over"]).toEqual({
      key: "download:over", title: "over", stage: "downloading", progress: 1, finishes: NOW + 10_000,
    });
    expect(byKey["download:zero"]?.started).toBeUndefined();
    expect(byKey["download:zero"]?.finishes).toBe(NOW + 600_000);
    expect(byKey["download:none"]).toEqual({ key: "download:none", title: "none", stage: "downloading", progress: 0.5 });
  });

  it("puts the nearest to done first and keeps three", () => {
    const summary = buildLiveActivitySummary(
      [
        item({ key: "waiting", status: "queued" }),
        item({ key: "slow", status: "downloading", progress: 90, timeLeft: "02:00:00" }),
        item({ key: "unknown-high", status: "downloading", progress: 80 }),
        item({ key: "unknown-low", status: "downloading", progress: 10 }),
        item({ key: "fast", status: "downloading", progress: 10, timeLeft: "00:05:00" }),
        item({ key: "importing", status: "importing" }),
      ],
      NOW,
    );
    expect(summary.items.map((entry) => entry.key)).toEqual([
      "download:importing",
      "download:fast",
      "download:slow",
    ]);
    expect(summary.more).toBe(3);
    const all = buildLiveActivitySummary(
      [
        item({ key: "unknown-low", status: "downloading", progress: 10 }),
        item({ key: "unknown-high", status: "downloading", progress: 80 }),
        item({ key: "waiting", status: "queued" }),
      ],
      NOW,
    );
    expect(all.items.map((entry) => entry.key)).toEqual([
      "download:unknown-high",
      "download:unknown-low",
      "download:waiting",
    ]);
    expect(all.more).toBe(0);
  });

  it("sends dates as seconds since 2001, and leaves out missing keys", () => {
    const state = contentState({
      items: [
        { key: "movie:1", title: "Arrival", stage: "downloading", progress: 0.5, finishes: NOW, started: NOW - 3_600_000 },
        { key: "series:2", title: "The Bear", stage: "waiting" },
      ],
      more: 1,
    });
    const nowApple = NOW / 1000 - 978_307_200;
    expect(APPLE_EPOCH_OFFSET_SECONDS).toBe(978_307_200);
    expect(state).toEqual({
      items: [
        { key: "movie:1", title: "Arrival", stage: "downloading", progress: 0.5, finishes: nowApple, started: nowApple - 3600 },
        { key: "series:2", title: "The Bear", stage: "waiting" },
      ],
      more: 1,
    });
    expect(JSON.stringify(state)).not.toContain("null");
  });
});

describe("whether a change is worth a push", () => {
  const base: LiveActivitySummary = {
    items: [{ key: "movie:1", title: "A", stage: "downloading", progress: 0.4, finishes: NOW, started: NOW - 60_000 }],
    more: 0,
  };
  const withLead = (change: Partial<LiveActivitySummary["items"][number]>): LiveActivitySummary => ({
    items: [{ ...base.items[0]!, ...change }],
    more: 0,
  });

  it("skips small moves", () => {
    expect(isCloseSummary(base, withLead({ progress: 0.449, finishes: NOW + 60_000, started: NOW - 120_000 }))).toBe(true);
  });

  it("pushes for progress, time, stage, title or count changes", () => {
    expect(isCloseSummary(base, withLead({ progress: 0.45 }))).toBe(false);
    expect(isCloseSummary(base, withLead({ finishes: NOW + 61_000 }))).toBe(false);
    expect(isCloseSummary(base, withLead({ started: undefined }))).toBe(false);
    expect(isCloseSummary(base, withLead({ stage: "importing" }))).toBe(false);
    expect(isCloseSummary(base, withLead({ key: "movie:2" }))).toBe(false);
    expect(isCloseSummary(base, { ...base, more: 1 })).toBe(false);
    expect(isCloseSummary(base, { items: [...base.items, ...base.items], more: 0 })).toBe(false);
  });

  it("counts two missing times as equal", () => {
    const a = withLead({ finishes: undefined, started: undefined });
    expect(isCloseSummary(a, withLead({ finishes: undefined, started: undefined }))).toBe(true);
  });
});

/** An APNs that records every push and answers from a script. */
class FakeApns implements ApnsSender {
  requests: ApnsRequest[] = [];
  answers: Array<ApnsResult | Error> = [];
  closed = false;

  async send(request: ApnsRequest): Promise<ApnsResult> {
    this.requests.push(request);
    const answer = this.answers.shift() ?? { status: 200 };
    if (answer instanceof Error) throw answer;
    return answer;
  }

  close(): void {
    this.closed = true;
  }
}

const TOKEN = "0aff007b".repeat(8);

function registration(overrides: Partial<LiveActivityRegistration> = {}): LiveActivityRegistration {
  return {
    deviceId: "phone-1",
    token: TOKEN,
    environment: "production",
    bundleId: "com.malpern.churn",
    registeredAt: NOW,
    ...overrides,
  };
}

function setup(options: { active?: (deviceId: string) => boolean } = {}) {
  const store = createLiveActivityStore({ stateDir: tempDir() });
  const apns = new FakeApns();
  let current = activity([]);
  let clock = NOW;
  const timers: Array<{ callback: () => void; ms: number }> = [];
  const logs: string[] = [];
  const pusher = createLiveActivityPusher({
    store,
    activity: async () => current,
    sender: apns,
    now: () => clock,
    setTimer: (callback, ms) => {
      const timer = { callback, ms };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      timers.splice(timers.indexOf(handle as (typeof timers)[number]), 1);
    },
    ...(options.active ? { isDeviceActive: options.active } : {}),
    log: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
  });
  return {
    store,
    apns,
    pusher,
    timers,
    logs,
    setActivity: (next: ActivityResponse) => {
      current = next;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const downloading = (progress: number, timeLeft = "00:30:00") =>
  item({ key: "d1", status: "downloading", tmdbId: 11, title: "Arrival", progress, timeLeft });

describe("the push loop", () => {
  it("runs only while something is registered", () => {
    const { store, pusher, timers } = setup();
    pusher.wake();
    expect(timers).toHaveLength(0);
    store.put(registration());
    pusher.wake();
    pusher.wake();
    expect(timers).toHaveLength(1);
    expect(timers[0]?.ms).toBe(30_000);
    pusher.stop();
    expect(timers).toHaveLength(0);
  });

  it("sends an update with Live Activity headers and an Apple-dated content state", async () => {
    const { store, apns, pusher, setActivity } = setup();
    store.put(registration());
    setActivity(activity([downloading(25)]));
    await pusher.tick();

    expect(apns.requests).toHaveLength(1);
    const [push] = apns.requests;
    expect(push?.token).toBe(TOKEN);
    expect(push?.environment).toBe("production");
    expect(push?.headers).toEqual({
      "apns-push-type": "liveactivity",
      "apns-topic": "com.malpern.churn.push-type.liveactivity",
      "apns-priority": "5",
    });
    const finishesUnix = NOW / 1000 + 1800;
    expect(push?.payload).toEqual({
      aps: {
        timestamp: NOW / 1000,
        event: "update",
        // stale-date is Unix time, 30 minutes after the lead's finish.
        "stale-date": finishesUnix + 1800,
        "content-state": {
          items: [
            {
              key: "movie:11",
              title: "Arrival",
              stage: "downloading",
              progress: 0.25,
              finishes: finishesUnix - 978_307_200,
              started: NOW / 1000 - 600 - 978_307_200,
            },
          ],
          more: 0,
        },
      },
    });
    expect(store.get("phone-1")?.lastSent?.items[0]?.progress).toBe(0.25);
  });

  it("uses now for the stale date when the lead has no finish time", async () => {
    const { store, apns, pusher, setActivity } = setup();
    store.put(registration());
    setActivity(activity([item({ key: "q", status: "queued" })]));
    await pusher.tick();
    const aps = (apns.requests[0]?.payload as { aps: Record<string, unknown> }).aps;
    expect(aps["stale-date"]).toBe(NOW / 1000 + 1800);
  });

  it("skips a push that is close to the last one, and sends one that isn't", async () => {
    const { store, apns, pusher, setActivity, advance } = setup();
    store.put(registration());
    setActivity(activity([downloading(25)]));
    await pusher.tick();
    advance(30_000);
    // 30 s later at the same pace: 1 point on, finish time unchanged.
    setActivity(activity([downloading(26, "00:29:30")]));
    await pusher.tick();
    expect(apns.requests).toHaveLength(1);
    setActivity(activity([downloading(31, "00:29:30")]));
    await pusher.tick();
    expect(apns.requests).toHaveLength(2);
  });

  it("ends the activity with what was moving, now ready, then sends nothing more", async () => {
    const { store, apns, pusher, setActivity, advance, timers } = setup();
    store.put(registration());
    setActivity(activity([downloading(90), item({ key: "q", status: "queued", kind: "series", tvdbId: 4, title: "Show" })]));
    await pusher.tick();
    advance(30_000);
    setActivity(activity([]));
    await pusher.tick();

    expect(apns.requests).toHaveLength(2);
    const end = apns.requests[1]!;
    expect(end.headers["apns-priority"]).toBe("10");
    expect(end.payload).toEqual({
      aps: {
        timestamp: NOW / 1000 + 30,
        event: "end",
        "dismissal-date": NOW / 1000 + 30 + 3600,
        "content-state": {
          items: [
            { key: "movie:11", title: "Arrival", stage: "ready" },
            { key: "series:4", title: "Show", stage: "ready" },
          ],
          more: 0,
        },
      },
    });
    expect(store.get("phone-1")?.ended).toBe(true);

    setActivity(activity([downloading(10)]));
    await pusher.tick();
    expect(apns.requests).toHaveLength(2);
    pusher.wake();
    expect(timers).toHaveLength(0);
  });

  it("sends nothing when nothing was ever moving", async () => {
    const { store, apns, pusher } = setup();
    store.put(registration());
    await pusher.tick();
    expect(apns.requests).toHaveLength(0);
  });

  it("doesn't take a qBittorrent outage for everything having arrived", async () => {
    const { store, apns, pusher, setActivity } = setup();
    store.put(registration());
    setActivity(activity([downloading(25)]));
    await pusher.tick();
    setActivity(activity([], "unreachable"));
    await pusher.tick();
    expect(apns.requests).toHaveLength(1);
    expect(store.get("phone-1")?.ended).toBeUndefined();
  });

  it("drops a token APNs says is gone", async () => {
    for (const answer of [
      { status: 410, reason: "Unregistered" },
      { status: 400, reason: "BadDeviceToken" },
      { status: 400, reason: "ExpiredToken" },
    ]) {
      const { store, apns, pusher, setActivity, logs } = setup();
      store.put(registration());
      apns.answers.push(answer);
      setActivity(activity([downloading(25)]));
      await pusher.tick();
      expect(store.get("phone-1"), JSON.stringify(answer)).toBeUndefined();
      expect(logs.join("\n")).not.toContain(TOKEN);
      expect(logs.join("\n")).toContain(TOKEN.slice(-6));
    }
  });

  it("keeps the token and tries again after other failures", async () => {
    const { store, apns, pusher, setActivity } = setup();
    store.put(registration());
    apns.answers.push({ status: 500, reason: "InternalServerError" }, new Error("connection reset"));
    setActivity(activity([downloading(25)]));
    await pusher.tick();
    await pusher.tick();
    await pusher.tick();
    expect(apns.requests).toHaveLength(3);
    expect(store.get("phone-1")?.lastSent).toBeDefined();
  });

  it("pushes to every registered phone from one download list", async () => {
    const { store, apns, pusher, setActivity } = setup();
    store.put(registration());
    store.put(registration({ deviceId: "phone-2", token: "ab".repeat(32), environment: "development" }));
    setActivity(activity([downloading(25)]));
    await pusher.tick();
    expect(apns.requests.map((request) => request.environment).sort()).toEqual(["development", "production"]);
  });

  it("forgets the phones that were signed out", async () => {
    const { store, apns, pusher, setActivity } = setup({ active: (deviceId) => deviceId !== "phone-1" });
    store.put(registration());
    setActivity(activity([downloading(25)]));
    await pusher.tick();
    expect(store.get("phone-1")).toBeUndefined();
    expect(apns.requests).toHaveLength(0);
  });
});

describe("the registration store", () => {
  it("persists 0600 and reads back after a restart", () => {
    const stateDir = tempDir();
    const store = createLiveActivityStore({ stateDir });
    store.put(registration());
    const file = path.join(stateDir, "live-activity.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(createLiveActivityStore({ stateDir }).get("phone-1")).toEqual(registration());
    store.remove("phone-1");
    expect(createLiveActivityStore({ stateDir }).size()).toBe(0);
  });

  it("starts empty when the file is unreadable, and says so", () => {
    const stateDir = tempDir();
    writeFileSync(path.join(stateDir, "live-activity.json"), "{not json");
    const warnings: string[] = [];
    const store = createLiveActivityStore({ stateDir, onWarning: (message) => warnings.push(message) });
    expect(store.size()).toBe(0);
    expect(warnings).toHaveLength(1);
  });
});

describe("the APNs provider token", () => {
  it("is an ES256 JWT with the key id and team, verifiable with the key's public half", () => {
    const { privatePem, publicPem } = testKey();
    const signer = createApnsTokenSigner({ key: privatePem, keyId: "KEY1234567", teamId: "TEAM123456" }, { now: () => NOW });
    const [header, claims, signature] = signer.token().split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEY1234567" });
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: NOW / 1000 });
    const raw = Buffer.from(signature!, "base64url");
    expect(raw).toHaveLength(64);
    expect(
      verify("sha256", Buffer.from(`${header}.${claims}`), { key: createPublicKey(publicPem), dsaEncoding: "ieee-p1363" }, raw),
    ).toBe(true);
  });

  it("is reused for 50 minutes, then signed again", () => {
    const { privatePem } = testKey();
    let clock = NOW;
    const signer = createApnsTokenSigner({ key: privatePem, keyId: "K", teamId: "T" }, { now: () => clock });
    const first = signer.token();
    clock += 49 * 60_000;
    expect(signer.token()).toBe(first);
    clock += 2 * 60_000;
    const second = signer.token();
    expect(second).not.toBe(first);
    signer.reset();
    expect(signer.token()).not.toBe(second);
  });
});

describe("APNs configuration", () => {
  it("is on only with a key, key id and team id", () => {
    const { privatePem } = testKey();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(parseApnsCredentials({})).toBeUndefined();
    expect(parseApnsCredentials({ CHURN_APNS_KEY: privatePem, CHURN_APNS_KEY_ID: "K" })).toBeUndefined();
    expect(parseApnsCredentials({ CHURN_APNS_KEY: "nope", CHURN_APNS_KEY_ID: "K", CHURN_APNS_TEAM_ID: "T" })).toBeUndefined();
    const oneLine = privatePem.trim().replace(/\n/g, "\\n");
    expect(parseApnsCredentials({ CHURN_APNS_KEY: oneLine, CHURN_APNS_KEY_ID: "K", CHURN_APNS_TEAM_ID: "T" })).toEqual({
      key: privatePem.trim(),
      keyId: "K",
      teamId: "T",
    });
    const file = path.join(tempDir(), "AuthKey.p8");
    writeFileSync(file, privatePem);
    expect(parseApnsCredentials({ CHURN_APNS_KEY_FILE: file, CHURN_APNS_KEY_ID: "K", CHURN_APNS_TEAM_ID: "T" })?.key).toBe(privatePem);
    warn.mockRestore();
  });
});

/** A config whose state lives in a temporary directory of this test's own. */
function makeConfig(apns: boolean): AppConfig {
  const serverDir = tempDir();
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
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" },
    prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 500 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 500 },
    ...(apns ? { apns: { key: testKey().privatePem, keyId: "KEY1234567", teamId: "TEAM123456" } } : {}),
  };
}

async function serverFor(config: AppConfig, apns = new FakeApns()) {
  const timers: unknown[] = [];
  const app = await buildServer(config, {
    liveActivity: {
      sender: apns,
      now: () => NOW,
      activity: async () => activity([downloading(25)]),
      setTimer: (callback) => {
        timers.push(callback);
        return callback;
      },
      clearTimer: (handle) => {
        timers.splice(timers.indexOf(handle), 1);
      },
    },
  });
  const device = app.sessionStore.create({ id: "user-1", name: "Ada", isAdmin: false }, "jellyfin-token", {
    kind: "device",
    deviceId: "phone-1",
    deviceName: "Ada's iPhone",
  });
  const browser = app.sessionStore.create({ id: "user-1", name: "Ada", isAdmin: false }, "jellyfin-token-2");
  return {
    app,
    timers,
    apns,
    bearer: { authorization: `Bearer ${device.cookieValue}` },
    cookie: { cookie: `churn_session=${browser.cookieValue}` },
  };
}

const body = { token: TOKEN, environment: "production", bundleId: "com.malpern.churn" };

describe("the Live Activity routes", () => {
  it("answers 501 and leaves the feature out of meta when APNs isn't set up", async () => {
    const { app, bearer } = await serverFor(makeConfig(false));
    const meta = await app.inject({ method: "GET", url: "/api/v1/meta" });
    expect(meta.json().features).not.toContain("live-activity-push");
    const response = await app.inject({ method: "POST", url: "/api/v1/live-activity", headers: bearer, payload: body });
    expect(response.statusCode).toBe(501);
    expect(response.json().error.code).toBe("live_activity_push_unavailable");
    const removed = await app.inject({ method: "DELETE", url: "/api/v1/live-activity", headers: bearer });
    expect(removed.statusCode).toBe(204);
    await app.close();
  });

  it("lists the feature in meta when APNs is set up", async () => {
    const { app } = await serverFor(makeConfig(true));
    const meta = await app.inject({ method: "GET", url: "/api/v1/meta" });
    expect(meta.json().features).toContain("live-activity-push");
    await app.close();
  });

  it("registers, replaces and removes a device's token, persisting it", async () => {
    const config = makeConfig(true);
    const { app, bearer, timers } = await serverFor(config);
    const file = path.join(config.stateDir, "live-activity.json");

    const created = await app.inject({ method: "POST", url: "/api/v1/live-activity", headers: bearer, payload: body });
    expect(created.statusCode).toBe(204);
    expect(timers).toHaveLength(1);
    let saved = JSON.parse(readFileSync(file, "utf8")) as LiveActivityRegistration[];
    expect(saved).toEqual([{ deviceId: "phone-1", ...body, registeredAt: NOW }]);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    await app.liveActivityPusher?.tick();
    saved = JSON.parse(readFileSync(file, "utf8")) as LiveActivityRegistration[];
    expect(saved[0]?.lastSent).toBeDefined();

    // The same token again keeps what was sent; a new one starts over.
    await app.inject({ method: "POST", url: "/api/v1/live-activity", headers: bearer, payload: body });
    expect((JSON.parse(readFileSync(file, "utf8")) as LiveActivityRegistration[])[0]?.lastSent).toBeDefined();
    const newToken = "cd".repeat(32);
    await app.inject({
      method: "POST",
      url: "/api/v1/live-activity",
      headers: bearer,
      payload: { ...body, token: newToken, environment: "development" },
    });
    saved = JSON.parse(readFileSync(file, "utf8")) as LiveActivityRegistration[];
    expect(saved).toEqual([
      { deviceId: "phone-1", token: newToken, environment: "development", bundleId: body.bundleId, registeredAt: NOW },
    ]);
    await app.close();

    // A restart picks the registration up again and keeps pushing.
    const restarted = await serverFor(config);
    expect(restarted.timers).toHaveLength(1);
    await restarted.app.liveActivityPusher?.tick();
    expect(restarted.apns.requests.map((request) => request.token)).toEqual([newToken]);

    const removed = await restarted.app.inject({ method: "DELETE", url: "/api/v1/live-activity", headers: restarted.bearer });
    expect(removed.statusCode).toBe(204);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
    await restarted.app.close();
    expect(restarted.apns.closed).toBe(true);
  });

  it("refuses bad bodies, signed-out callers and browser sessions", async () => {
    const { app, bearer, cookie } = await serverFor(makeConfig(true));
    for (const payload of [
      { ...body, token: "ABCDEF0123456789" },
      { ...body, token: "abc" },
      { ...body, environment: "staging" },
      { ...body, bundleId: "not a bundle" },
    ]) {
      const response = await app.inject({ method: "POST", url: "/api/v1/live-activity", headers: bearer, payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const signedOut = await app.inject({ method: "POST", url: "/api/v1/live-activity", payload: body });
    expect(signedOut.statusCode).toBe(401);
    const browser = await app.inject({ method: "POST", url: "/api/v1/live-activity", headers: cookie, payload: body });
    expect(browser.statusCode).toBe(403);
    await app.close();
  });
});
