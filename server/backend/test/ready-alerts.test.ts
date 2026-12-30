import { readdirSync, chmodSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import {createMemorySessionStore} from "../src/auth.js";
import type { ApnsRequest, ApnsResult } from "../src/apns.js";
import { createReadyAlerts, READY_CHECK_MS } from "../src/ready-alerts.js";
import { createSignInAlertStore } from "../src/sign-in-alerts.js";
import type { ActivityItem, ActivityResponse, LibraryItem } from "../src/types.js";

const START = Date.UTC(2026, 11, 26, 20);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const token = (n: number) => `0${n}`.repeat(32);

const movie = { key: "m1", kind: "movie", title: "Arrival", tmdbId: 329865 } as Partial<ActivityItem>;
const show = { key: "s1", kind: "series", title: "The Bear", tvdbId: 403294 } as Partial<ActivityItem>;
const inLibrary = (type: "Movie" | "Series", id: number, addedAt: string): LibraryItem =>
  ({ id: `item-${id}`, name: "x", type, addedAt, ...(type === "Movie" ? { tmdbId: id } : { tvdbId: id }) }) as LibraryItem;

function fixture({ onTestFinished }: { onTestFinished: (cleanup: () => void) => void }) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "ready-alerts-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createSignInAlertStore({ stateDir });
  const requests: ApnsRequest[] = [];
  const answers: ApnsResult[] = [];
  const state = {
    syncDirectory: undefined as undefined | (()=>void),
    devices: undefined as undefined | (() => {deviceId:string; userId:string; accessToken:string; deviceKind:string}[]),
    onLibrary: undefined as undefined | (() => Promise<void>),
    now: START,
    onSend: undefined as undefined | (() => Promise<ApnsResult>),
    downloads: [] as Partial<ActivityItem>[],
    activityOk: true,
    libraries: { ada: [], ben: [] } as Record<string, LibraryItem[] | "down">,
    signedIn: [
      { deviceId: "ada-phone", deviceKind: "phone", userId: "ada", accessToken: "a" },
      { deviceId: "ada-mac", deviceKind: "computer", userId: "ada", accessToken: "a" },
      { deviceId: "ben-phone", deviceKind: "phone", userId: "ben", accessToken: "b" },
      { deviceId: "tv", deviceKind: "tv", userId: "ada", accessToken: "a" },
      { deviceId: "old-app", deviceKind: "phone", userId: "ada", accessToken: "a" },
    ],
  };
  for (const [index, { deviceId }] of state.signedIn.entries()) {
    store.put({
      deviceId, token: token(index), environment: "production", bundleId: "com.malpern.churn", registeredAt: START,
      ...(deviceId === "old-app" ? {} : { ready: true }),
    });
  }
  const build = (decisionLimits?: {device:number; account?:number; total:number; destinations?:number}) => createReadyAlerts({
    ...(decisionLimits ? {decisionLimits} : {}),
    ...(state.syncDirectory ? {syncDirectory:state.syncDirectory} : {}),
    stateDir, store,
    now: () => state.now,
    devices: () => state.devices?.() ?? state.signedIn,
    activity: async () => ({
      services: [{ id: "qbittorrent", state: state.activityOk ? "ok" : "unreachable", count: 0 }],
      items: state.downloads,
    }) as unknown as ActivityResponse,
    library: async ({ userId }) => {
      if (state.onLibrary) await state.onLibrary();
      const items = state.libraries[userId]!;
      if (items === "down") throw new Error("down");
      return items;
    },
    sender: { close: () => {}, send: async (request) => { requests.push(request); return state.onSend?.() ?? answers.shift() ?? { status: 200 }; } },
  });
  const alerts = build();
  /** Looks every 30 seconds for this long, as the server does. */
  const pass = async (ms: number, by = alerts) => {
    for (const end = state.now + ms; state.now < end;) { state.now += 30 * SECOND; await by.check(); }
  };
  const tokens = () => requests.map((request) => request.token).sort();
  return { state, store, requests, answers, alerts, build, pass, tokens, stateDir };
}

it.concurrent("tells each person's phone and Mac once, when their library has it", async (ctx) => {
  const { state, requests, pass, tokens, stateDir } = fixture(ctx);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  await pass(5 * MINUTE);
  expect(requests).toHaveLength(0);
  state.libraries.ada = [inLibrary("Movie", 329865, "2026-12-26T20:05:00.000Z")];
  await pass(10 * MINUTE);
  expect(tokens()).toEqual([token(0), token(1)]);
  expect(requests[0]).toMatchObject({
    headers: { "apns-push-type": "alert", "apns-topic": "com.malpern.churn", "apns-collapse-id": "ready.movie:329865" },
    payload: { aps: { alert: { title: "Arrival", body: "Ready to watch." }, "thread-id": "ready" }, churnReady: { key: "movie:329865" } },
  });
  expect(statSync(path.join(stateDir, "ready-alerts.json")).mode & 0o777).toBe(0o600);
});

it.concurrent("post-rename failure suspends grants until the directory sync succeeds", ctx => {
  const {state,build} = fixture(ctx);
  let failing = true;
  state.syncDirectory = () => {if (failing) throw new Error("I/O");};
  const alerts = build();
  const keys = ["movie:2"];
  expect(() => alerts.claim("ada-phone",keys,["one"])).toThrow("I/O");
  expect(() => alerts.claim("ada-phone",keys,["two"])).toThrow("unavailable");
  failing = false;
  expect(alerts.claim("ada-phone",keys,["one"])).toEqual(keys);
  expect(alerts.claim("ada-phone",keys,["two"])).toEqual([]);
  state.syncDirectory = undefined;
  const next = build();
  expect(next.claim("ada-phone",keys,["one"])).toEqual(keys);
  expect(next.claim("ada-phone",keys,["two"])).toEqual([]);
});

for (const code of ["ECONNREFUSED","ETIMEDOUT","ECONNRESET"]) it.concurrent("retries failed connect "+code+" without claiming delivery", async ctx => {
  const {state,pass,requests,build} = fixture(ctx);
  state.signedIn = [state.signedIn[0]!];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  state.onSend = async () => {
    state.onSend = undefined;
    throw Object.assign(new Error("connection failed"),{code,syscall:"connect"});
  };
  await pass(90*SECOND);
  await pass(2*MINUTE,build());
  expect(requests).toHaveLength(2);
});

it.concurrent("a lost APNs reply retains the delivery across a restart", async ctx => {
  const {state,pass,requests,build,alerts} = fixture(ctx);
  state.signedIn = [state.signedIn[0]!];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  state.onSend = async () => {throw new Error("lost reply");};
  await pass(3*MINUTE);
  expect(requests).toHaveLength(1);
  expect(alerts.claim("ada-phone",["movie:329865"],["one"])).toEqual([]);
  const restarted = build();
  await pass(MINUTE,restarted);
  expect(restarted.claim("ada-phone",["movie:329865"],["two"])).toEqual([]);
  expect(requests).toHaveLength(1);
});

it.concurrent("restart treats a dispatched push as delivered when saving the reply failed", async ctx => {
  const {state,pass,requests,build,stateDir} = fixture(ctx);
  state.signedIn = [state.signedIn[0]!];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  state.onSend = async () => {
    chmodSync(stateDir,0o500);
    return {status:200};
  };
  try { await pass(2*MINUTE); }
  finally { chmodSync(stateDir,0o700); }
  state.onSend = undefined;
  expect(requests).toHaveLength(1);
  const restarted = build();
  await pass(2*MINUTE,restarted);
  expect(requests).toHaveLength(1);
  expect(restarted.claim("ada-phone",["movie:329865"],["retry"])).toEqual([]);
});

it.concurrent("leaves a title to an app that announces it itself", async (ctx) => {
  const { state, alerts, pass, tokens } = fixture(ctx);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "2026-12-26T20:01:00.000Z")];
  await pass(30 * SECOND);
  expect(alerts.claim("ada-phone", ["movie:329865"])).toEqual(["movie:329865"]);
  await pass(5 * MINUTE);
  expect(tokens()).toEqual([token(1)]);
  // The Mac opens later: it was told by the push already.
  expect(alerts.claim("ada-mac", ["movie:329865", "movie:1"])).toEqual(["movie:1"]);
});

for (const local of [true,false]) it.concurrent("a phone delivery never blocks a local-only Mac, local "+local, async ctx => {
  const { store, state, alerts, build, pass } = fixture(ctx);
  store.remove("ada-mac");
  const keys = ["movie:329865"];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  if (local) expect(alerts.claim("ada-phone",keys,["phone"])).toEqual(keys);
  await pass(2*MINUTE);
  const batch = [...keys, "movie:12"];
  expect(build().claim("ada-mac",batch,["one","two"])).toEqual(batch);
});

it.concurrent("separates two arrivals even with no push audience between them", async ctx => {
  const { state, store, alerts, pass, build } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  const keys = ["series:403294"];
  state.signedIn = [phone];
  state.downloads = [show];
  await pass(MINUTE);
  state.downloads = [];
  await pass(MINUTE);
  expect(alerts.claim(phone.deviceId,keys,["one"])).toEqual(keys);
  state.signedIn = [];
  store.remove(phone.deviceId);
  state.downloads = [show];
  await pass(MINUTE);
  state.downloads = [];
  await pass(MINUTE);
  state.signedIn = [{...phone,deviceId:"next"}];
  store.put({...registration,deviceId:"next"});
  expect(build().claim("next",keys,["two"])).toEqual(keys);
});

it.concurrent("sends one notice for a batch of episodes, and another for a later batch", async (ctx) => {
  const { state, requests, pass } = fixture(ctx);
  state.signedIn = state.signedIn.slice(0, 1);
  state.libraries.ada = [inLibrary("Series", 403294, "2026-12-01T00:00:00.000Z")];
  state.downloads = [show];
  await pass(MINUTE);
  // The first of them is in, the rest still coming.
  state.libraries.ada = [inLibrary("Series", 403294, "2026-12-26T20:01:00.000Z")];
  await pass(10 * MINUTE);
  expect(requests).toHaveLength(0);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Series", 403294, "2026-12-26T20:11:00.000Z")];
  await pass(10 * MINUTE);
  expect(requests).toHaveLength(1);
  state.downloads = [show];
  await pass(MINUTE);
  state.downloads = [];
  await pass(5 * MINUTE);
  expect(requests).toHaveLength(1);
  state.libraries.ada = [inLibrary("Series", 403294, "2026-12-26T21:00:00.000Z")];
  await pass(5 * MINUTE);
  expect(requests).toHaveLength(2);
});

it.concurrent("says nothing about a cancelled download, even of a show already there", async (ctx) => {
  const { state, requests, pass } = fixture(ctx);
  state.libraries.ada = [inLibrary("Series", 403294, "2026-12-01T00:00:00.000Z")];
  state.downloads = [show, movie];
  await pass(MINUTE);
  state.downloads = [];
  await pass(25 * 60 * MINUTE);
  expect(requests).toHaveLength(0);
});

it.concurrent("waits while downloads or a library can't be read, and carries on after a restart", async (ctx) => {
  const { state, requests, pass, build, tokens } = fixture(ctx);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.activityOk = false;
  state.libraries.ada = "down";
  await pass(5 * MINUTE);
  state.activityOk = true;
  await pass(5 * MINUTE);
  expect(requests).toHaveLength(0);
  const restarted = build();
  state.libraries.ada = [inLibrary("Movie", 329865, "2026-12-26T20:01:00.000Z")];
  await pass(5 * MINUTE, restarted);
  expect(tokens()).toEqual([token(0), token(1)]);
  await pass(5 * MINUTE, build());
  expect(requests).toHaveLength(2);
});

it.concurrent("forgets a dead token, tries again after a refusal, and never tells a signed-out device", async (ctx) => {
  const { state, store, requests, answers, pass } = fixture(ctx);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.signedIn = state.signedIn.filter(({ deviceId }) => deviceId !== "ada-mac");
  state.libraries.ada = [inLibrary("Movie", 329865, "2026-12-26T20:01:00.000Z")];
  answers.push({ status: 503 }, { status: 410, reason: "Unregistered" });
  await pass(10 * MINUTE);
  expect(requests.map((request) => request.token)).toEqual([token(0), token(0)]);
  expect(store.get("ada-phone")).toBeUndefined();
});

for (const change of ["logout","person","session","registration","token","bundleId","registeredAt","environment"]) it.concurrent("checks the recipient after a suspended read: "+change,async ctx=>{
  const {state,store,alerts,pass,requests}=fixture(ctx);
  state.signedIn=state.signedIn.slice(0,1);
  state.downloads=[movie];
  await pass(MINUTE);
  state.downloads=[];
  state.libraries.ada=[inLibrary("Movie",329865,new Date(state.now).toISOString())];
  await pass(SECOND);
  state.now+=MINUTE;
  let resume!:()=>void, reached!:()=>void;
  const started=new Promise<void>(r=>{reached=r});
  state.onLibrary=()=>new Promise<void>(r=>{resume=r;reached()});
  const checking=alerts.check();
  await started;
  if(change==="logout") state.signedIn=[];
  if(change==="person") state.signedIn[0]!.userId="ben";
  if(change==="session") state.signedIn[0]!.accessToken="new";
  if(change==="registration") store.remove("ada-phone");
  const replacement = {
    token:token(8),bundleId:"com.example.replacement",registeredAt:state.now,environment:"development"
  } as const;
  if(change in replacement) {
    const previous=store.get("ada-phone")!;
    // Identical re-registration is a no-op until the old registration is removed.
    if(change==="registeredAt") store.remove("ada-phone");
    store.put({...previous,[change]:replacement[change as keyof typeof replacement]});
  }
  resume();
  await checking;
  expect(requests).toHaveLength(0);
  if(change in replacement) {
    state.onLibrary=undefined;
    await pass(5*MINUTE);
    expect(requests.map(r=>r.token)).toEqual([store.get("ada-phone")!.token]);
    if(change==="environment") expect(requests[0]?.environment).toBe("development");
  }
});

it.concurrent("drops a device expiring during a library read before the next sweep", async ctx=>{
  const {state,store,pass,requests}=fixture(ctx);
  const sessions=createMemorySessionStore({ttlMs:1,deviceTtlMs:4*MINUTE,now:()=>state.now,sweepIntervalMs:0});
  ctx.onTestFinished(()=>sessions.close());
  const {record}=sessions.create({id:"ada",name:"Ada",isAdmin:false},"fake",{kind:"device",deviceKind:"phone",deviceName:"Phone"});
  store.put({...store.get("ada-phone")!,deviceId:record.deviceId});
  state.devices=()=>sessions.listDevices().map(d=>({deviceId:d.deviceId,userId:d.user.id,accessToken:d.accessToken,deviceKind:"phone"}));
  state.downloads=[movie];
  await pass(MINUTE);
  state.downloads=[];
  state.libraries.ada=[inLibrary("Movie",329865,new Date(state.now).toISOString())];
  await pass(MINUTE);
  state.onLibrary=async()=>{await Promise.resolve();state.now+=4*MINUTE;};
  await pass(30*SECOND);
  expect(state.now).toBeGreaterThan(START+4*MINUTE);
  expect(requests).toHaveLength(0);
});

it.concurrent("replays only the same device's grant after a lost response and restart", (ctx) => {
  const { alerts, build } = fixture(ctx);
  const keys = ["movie:1", "movie:2"];
  const ids = ["a", "b"];
  expect(alerts.claim("ada-phone", keys, ids)).toEqual(keys);
  expect(alerts.claim("ada-mac", keys)).toEqual(keys);
  const restarted = build();
  expect(restarted.claim("ada-phone", keys, ["a", "c"])).toEqual(["movie:1"]);
  expect(restarted.claim("ada-phone", ["movie:2"], ["b"])).toEqual(["movie:2"]);
  expect(restarted.claim("ada-phone", keys)).toEqual([]);
  expect(restarted.claim("ada-mac", keys, ids)).toEqual([]);
});

it.concurrent("replaying the prior arrival cannot consume a fresh grant for the same title", async (ctx) => {
  const { alerts, build, state } = fixture(ctx);
  const keys = ["movie:329865"];
  expect(alerts.claim("ada-phone", keys, ["old"])).toEqual(keys);
  state.downloads = [movie];
  await alerts.check();
  const next = build();
  expect(next.claim("ada-phone", keys, ["old"])).toEqual(keys);
  expect(next.claim("ada-phone", keys, ["new"])).toEqual(keys);
});

it.concurrent("does not acknowledge a grant that could not be persisted", async (ctx) => {
  const { alerts, stateDir, build, state: fixtureState } = fixture(ctx);
  rmSync(stateDir, {recursive:true, force:true});
  expect(() => alerts.claim("ada-phone", ["movie:1"], ["id"])).toThrow();
  for (let n = 2; n < 12; n++) expect(() => alerts.claim("ada-phone", ["movie:"+n], ["id"])).toThrow();
  mkdirSync(stateDir);
  const active = fixtureState.signedIn;
  fixtureState.signedIn = [];
  await alerts.check();
  const empty = JSON.parse(readFileSync(path.join(stateDir,"ready-alerts.json"),"utf8"));
  expect(empty.told).toEqual({});
  expect(empty.accepted).toEqual({});
  fixtureState.signedIn = active;
  expect(alerts.claim("ada-phone", ["movie:1"], ["id"])).toEqual(["movie:1"]);
  const state = JSON.parse(readFileSync(path.join(stateDir,"ready-alerts.json"),"utf8"));
  expect(Object.keys(state.told)).toEqual(["movie:1"]);
  expect(Object.keys(state.accepted)).toEqual(["movie:1"]);
  expect(build().claim("ada-phone", ["movie:1"], ["id"])).toEqual(["movie:1"]);
});

it.concurrent("a lost denial cannot become a grant for a newer download", async (ctx) => {
  const { alerts, build, state } = fixture(ctx);
  const keys = ["movie:329865"];
  alerts.claim("ada-phone", keys);
  expect(alerts.claim("ada-phone", keys, ["old"])).toEqual([]);
  state.downloads = [movie];
  await alerts.check();
  const next = build();
  expect(next.claim("ada-phone", keys, ["old"])).toEqual([]);
  expect(next.claim("ada-phone", keys, ["new"])).toEqual(keys);
});

it.concurrent("bounds decisions, preserves replays and reclaims capacity without a sweep", (ctx) => {
  const { state, build } = fixture(ctx);
  const limits = { device: 2, total: 3 };
  const alerts = build(limits);
  const keys = ["movie:1"];
  expect(alerts.claim("ada-phone", keys, ["first"])).toEqual(keys);
  expect(alerts.claim("ada-phone", keys, ["denied"])).toEqual([]);
  expect(() => alerts.claim("ada-phone", keys, ["more"])).toThrow();
  const next = build(limits);
  expect(() => next.claim("ben-phone", ["movie:2", "movie:3"], ["x", "y"])).toThrow();
  expect(next.claim("ben-phone", ["movie:2"], ["x"])).toEqual(["movie:2"]);
  expect(() => next.claim("ada-mac", keys, ["other"])).toThrow();
  expect(next.claim("ada-phone", keys, ["first"])).toEqual(keys);
  expect(next.claim("ada-phone", keys, ["denied"])).toEqual([]);
  state.now += 31 * 24 * 60 * MINUTE;
  expect(next.claim("ada-phone", ["movie:4"], ["fresh"])).toEqual(["movie:4"]);
});

it.concurrent("isolates accounts and reclaims revoked devices without evicting active replies", (ctx) => {
  const { build, state } = fixture(ctx);
  const limits = { device: 2, account: 2, total: 3 };
  const alerts = build(limits);
  const keys = ["movie:1"];
  alerts.claim("ada-phone", keys, ["first"]);
  alerts.claim("ada-mac", keys, ["second"]);
  expect(() => alerts.claim("ada-phone", keys, ["third"])).toThrow();
  expect(alerts.claim("ben-phone", keys, ["other"])).toEqual(keys);
  state.signedIn = state.signedIn.filter(d => d.deviceId !== "ada-mac");
  const next = build(limits);
  expect(next.claim("ada-phone", keys, ["third"])).toEqual([]);
  expect(next.claim("ada-phone", keys, ["first"])).toEqual(keys);
  expect(next.claim("ben-phone", keys, ["other"])).toEqual(keys);
});

it.concurrent("expires same-title claims even without a download sweep", (ctx) => {
  const { alerts, state } = fixture(ctx);
  const keys = ["movie:1"];
  alerts.claim("ada-phone", keys, ["first"]);
  alerts.claim("ada-mac", keys);
  state.now += 31 * 86400000;
  expect(alerts.claim("ada-phone", keys, ["first"])).toEqual(keys);
  expect(alerts.claim("ada-mac", keys)).toEqual(keys);
});

it.concurrent("bounds legacy claims and releases their capacity on revocation", (ctx) => {
  const { build, state } = fixture(ctx);
  const alerts = build({ device: 1, account: 1, total: 2 });
  alerts.claim("ada-phone", ["movie:1"]);
  expect(alerts.claim("ada-phone", ["movie:1"])).toEqual([]);
  expect(() => alerts.claim("ada-mac", ["movie:2"])).toThrow();
  expect(alerts.claim("ben-phone", ["movie:2"])).toEqual(["movie:2"]);
  state.signedIn = state.signedIn.filter(d => d.deviceId !== "ada-phone");
  expect(alerts.claim("ada-mac", ["movie:2"])).toEqual(["movie:2"]);
});

it.concurrent("defers a claim until the push is answered and grants after rejection", async ctx => {
  const { state, pass, alerts, build, store } = fixture(ctx);
  state.signedIn = state.signedIn.filter(device => device.deviceId !== "ada-mac");
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "new")];
  let resume!: (result: ApnsResult) => void;
  const pending = new Promise<ApnsResult>(resolve => { resume = resolve; });
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  state.onSend = () => { started(); return pending; };
  const sweep = pass(90 * SECOND);
  await sending;
  const replacement = { ...store.get("ada-phone")!, bundleId: "com.malpern.corrected", registeredAt: state.now };
  store.put(replacement);
  const keys = ["movie:329865"];
  try {
    expect(() => alerts.claim("ada-phone", keys, ["id"])).toThrow();
    alerts.claim("ben-phone", ["movie:4"], ["different"]);
  } finally {
    resume({ status: 400, reason: "DeviceTokenNotForTopic" });
    await sweep;
  }
  expect(store.get("ada-phone")).toEqual(replacement);
  expect(build().claim("ada-phone", keys, ["id"])).toEqual(keys);
});

const malformed = [{ before: { ada: 1 } }, { readyAt: { ada: "now" } }, { leftAt: null }, { lastLook: "bad" }]
  .map(fields => JSON.stringify({ pending: { "movie:329865": { title: "Arrival", before: {}, readyAt: {}, ...fields } }, told: {} }));
for (const bad of [...malformed, "{", '{"pending":{},"told":{},"decisions":{"invalid":5}}', "directory"]) it.concurrent(
  "preserves unavailable alert history " + bad, async (ctx) => {
    const { build, stateDir, state, requests, pass } = fixture(ctx);
    const file = path.join(stateDir, "ready-alerts.json");
    if (bad === "directory") mkdirSync(file);
    else writeFileSync(file, bad);
    const alerts = build();
    state.downloads = [movie];
    await alerts.check();
    state.downloads = [];
    state.libraries.ada = [inLibrary("Movie", 329865, "new")];
    await pass(5 * MINUTE, alerts);
    if (bad === "directory") {
      expect(requests).toHaveLength(0);
      expect(() => alerts.claim("ada-phone", ["movie:1"], ["id"])).toThrow();
    } else {
      const copy = readdirSync(stateDir).find(name => name.startsWith("ready-alerts.json.corrupt-"));
      expect(copy).toBeDefined();
      expect(readFileSync(path.join(stateDir,copy!), "utf8")).toBe(bad);
      expect(alerts.claim("ada-phone", ["movie:1"], ["id"])).toEqual(["movie:1"]);
      expect(build().claim("ada-phone", ["movie:1"], ["id"])).toEqual(["movie:1"]);
    }
  });

for (const change of ["token", "bundle", "environment", "preference", "disabled", "removed", "replaced"]) it.concurrent(
  "an accepted push follows the destination when changing " + change, async ctx => {
  const { state, store, pass, requests, alerts, build } = fixture(ctx);
  state.signedIn = state.signedIn.slice(0, 1);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "new")];
  let resume!: (result: ApnsResult) => void;
  const pending = new Promise<ApnsResult>(resolve => { resume = resolve; });
  let started!: () => void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  state.onSend = () => { started(); return pending; };
  const sweep = pass(90 * SECOND);
  await sending;
  const previous = store.get("ada-phone")!;
  store.put({ ...previous, registeredAt: state.now,
    token: change === "token" ? token(9) : previous.token,
    environment: change === "environment" ? "development" : previous.environment,
    bundleId: change === "bundle" ? "com.malpern.corrected" : previous.bundleId,
    ready: change !== "disabled", vpnOnly: change === "preference" });
  const gap = change === "removed" || change === "replaced";
  if (gap) store.remove("ada-phone");
  resume({ status: 200 });
  await sweep;
  state.onSend = undefined;
  const restarted = build();
  if (gap) {
    expect(restarted.claim("ada-phone", ["movie:329865"], ["gap"])).toEqual([]);
    store.put({ ...previous, token: change === "removed" ? previous.token : token(7), registeredAt: state.now });
  }
  if (change === "disabled") store.put({ ...previous, registeredAt: state.now });
  await pass(2 * MINUTE, restarted);
  expect(requests).toHaveLength(["preference", "disabled", "removed"].includes(change) ? 1 : 2);
  expect(requests.at(-1)).toMatchObject({ token: store.get("ada-phone")!.token, environment: store.get("ada-phone")!.environment });
  expect(restarted.claim("ada-phone", ["movie:329865"], ["claim"])).toEqual([]);
});

it.concurrent("a cancelled second download cannot reuse a revoked recipient's arrival", async ctx => {
  const { state, alerts, pass, build, requests } = fixture(ctx);
  const [phone, mac] = state.signedIn;
  state.signedIn = [phone!];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(1);
  state.signedIn = [mac!];
  alerts.claim("ada-mac", ["movie:42"]);
  const next = build();
  state.downloads = [movie];
  await pass(MINUTE, next);
  state.downloads = [];
  await pass(3 * MINUTE, next);
  expect(requests).toHaveLength(1);
});

it.concurrent("cycling destinations cannot repeat an accepted push after restart", async ctx => {
  const { state, store, pass, build, requests } = fixture(ctx);
  state.signedIn = state.signedIn.slice(0, 1);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  const original = store.get("ada-phone")!;
  for (let index = 0; index < 9; index++) {
    store.put({ ...original, token: token(index), registeredAt: state.now });
    await pass(2 * MINUTE);
  }
  store.put(original);
  await pass(2 * MINUTE, build());
  expect(requests.filter(r => r.token === original.token)).toHaveLength(1);
});

it.concurrent("one APNs destination receives a title once across simultaneous and replacement sessions", async ctx => {
  const { state, store, pass, build, requests, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  state.signedIn = [phone, { ...phone, deviceId: "second" }];
  store.put({ ...registration, deviceId: "second" });
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(1);
  for (const device of state.signedIn) expect(alerts.claim(device.deviceId, ["movie:329865"])).toEqual([]);
  state.signedIn = [{ ...phone, deviceId: "third" }];
  store.put({ ...registration, deviceId: "third" });
  const next = build();
  await pass(3 * MINUTE, next);
  expect(requests).toHaveLength(1);
  expect(next.claim("third", ["movie:329865"])).toEqual([]);
});

for (const removed of [true,false]) for (const local of [true,false]) it.concurrent("replacement remembers arrival, removed " + removed + ", local " + local, async ctx => {
  const { state, store, pass, build, requests, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  state.signedIn = [phone, { ...phone, deviceId: "second" }];
  store.put({ ...registration, deviceId: "second" });
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  const keys = ["movie:329865"];
  if (local) expect(alerts.claim(phone.deviceId, keys, ["first"])).toEqual(keys);
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(local ? 0 : 1);
  state.now += 2 * 86400000;
  state.signedIn = [{ ...phone, deviceId: "replacement" }];
  expect(() => build().claim("replacement",keys,["later"])).toThrow("pending");
  store.put({ ...registration, deviceId: "replacement", registeredAt: state.now });
  if (removed) {
    alerts.registered();
    store.remove("replacement");
  }
  await alerts.check();
  expect(build().claim("replacement", keys, ["later"])).toEqual([]);
});

it.concurrent("an active registration for another account never receives the prior account's library alerts", async ctx => {
  const { state, store, pass, requests, alerts } = fixture(ctx);
  state.signedIn = state.signedIn.filter(d => d.deviceKind === "phone" && d.deviceId !== "old-app");
  store.put({ ...store.get("ada-phone")!, deviceId: "ben-phone", registeredAt: state.now + 1 });
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(0);
  expect(alerts.claim("ben-phone", ["movie:329865"])).toEqual(["movie:329865"]);
});

it.concurrent("reserves the final destination while a push is in flight", async ctx => {
  const { state, pass, build, requests } = fixture(ctx);
  const alerts = build({ device: 20, total: 20, destinations: 1 });
  state.downloads = [movie];
  await pass(MINUTE, alerts);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  let blocked = false;
  state.onSend = async () => {
    try { alerts.claim("ben-phone", ["movie:99"], ["another"]); }
    catch (error) { blocked = String(error).includes("Too many"); }
    return { status: 200 };
  };
  await pass(2 * MINUTE, alerts);
  expect(requests).toHaveLength(1);
  expect(blocked).toBe(true);
});

it.concurrent("binds a local grant during a registration gap to the returning destination", async ctx => {
  const { state, store, build, pass, alerts, requests } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  state.signedIn = [phone];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  store.remove(phone.deviceId);
  const keys = ["movie:329865"];
  expect(alerts.claim(phone.deviceId, keys, ["first"])).toEqual(keys);
  store.put(registration);
  state.signedIn.push({ ...phone, deviceId: "second" });
  store.put({ ...registration, deviceId: "second" });
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  await pass(2 * MINUTE, build());
  expect(requests).toHaveLength(0);
  expect(build().claim("second", keys, ["later"])).toEqual([]);
});

it.concurrent("a returning registration covers a peer that later unregisters", ctx => {
  const { store, alerts, build } = fixture(ctx);
  const keys = ["movie:12"];
  const phone = store.get("ada-phone")!;
  store.remove(phone.deviceId);
  expect(alerts.claim(phone.deviceId, keys, ["first"])).toEqual(keys);
  store.put({...phone, deviceId:"ada-mac"});
  store.put(phone);
  alerts.registered();
  store.remove("ada-mac");
  expect(build().claim("ada-mac",keys,["peer"])).toEqual([]);
});

it.concurrent("full peer capacity keeps the destination and defers uncertain claims", ctx => {
  const { store, build } = fixture(ctx);
  const alerts = build({device:10,total:1});
  const keys = ["movie:12"];
  const phone = store.get("ada-phone")!;
  store.remove(phone.deviceId);
  expect(alerts.claim(phone.deviceId, keys, ["first"])).toEqual(keys);
  store.put({...phone, deviceId:"ada-mac"});
  store.put(phone);
  alerts.registered();
  store.remove("ada-mac");
  expect(() => build().claim("ada-mac",keys,["peer"])).toThrow("Too many");
  store.put({...phone,deviceId:"ada-mac",token:token(13)});
  expect(() => build().claim("ada-mac",keys,["peer"])).toThrow("Too many");
  store.put({...phone, deviceId:"ada-mac"});
  // Legacy requests need no idempotency slot. A new claim ID still
  // requires a durable reply, so retry that one after capacity recovers.
  expect(build({device:10,total:1}).claim("ada-mac",keys)).toEqual([]);
  expect(build().claim("ada-mac",keys,["peer"])).toEqual([]);
  expect(build().claim("old-app",keys,["separate"])).toEqual(keys);
});

it.concurrent("a local grant binds once even across restart and registration rotation", ctx => {
  const { store, build } = fixture(ctx);
  const limits = {device: 10, total: 10, destinations: 3};
  const alerts = build(limits);
  const record = store.get("ada-phone")!;
  const keys = ["movie:12"];
  expect(alerts.claim(record.deviceId, keys, ["old"])).toEqual(keys);
  store.put({...record, token: token(10)});
  const next = build(limits);
  next.registered();
  expect(next.claim(record.deviceId, ["movie:13"], ["new"])).toEqual(["movie:13"]);
  store.put({...record, token: token(10), deviceId:"ada-mac"});
  const rotated = build(limits);
  expect(rotated.claim("ada-mac",keys,["other"])).toEqual(keys);
  expect(() => rotated.claim("ada-mac",["movie:14"],["fourth"])).toThrow("Too many");
});

it.concurrent("a denied claim stays delivered when the destination goes away", ctx => {
  const { store, alerts, build } = fixture(ctx);
  const keys = ["movie:12"];
  const record = store.get("ada-phone")!;
  expect(alerts.claim("ada-phone", keys, ["old"])).toEqual(keys);
  store.put({...record,deviceId:"ada-mac"});
  expect(alerts.claim("ada-mac",keys,["first"])).toEqual([]);
  store.remove("ada-mac");
  expect(build().claim("ada-mac",keys,["next"])).toEqual([]);
});

for (const late of [true,false]) it.concurrent("shared local alert supersedes earlier push, late peer "+late, async ctx => {
  const {state,store,pass,requests,alerts,build} = fixture(ctx);
  const phone = state.signedIn[0]!;
  const original = store.get(phone.deviceId)!;
  state.signedIn = [phone];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  await pass(2*MINUTE);
  expect(requests).toHaveLength(1);
  state.signedIn.push({...phone,deviceId:"other"});
  for (const deviceId of late ? ["other"] : [phone.deviceId,"other"]) store.put({...original,deviceId,token:token(9)});
  const keys = ["movie:329865"];
  expect(alerts.claim("other",keys,["new"])).toEqual(keys);
  if (late) {
    store.put({...original,token:token(9)});
    alerts.registered();
  }
  store.put({...original,token:token(10)});
  await pass(MINUTE,build());
  expect(requests).toHaveLength(1);
});

for (const local of [true, false]) it.concurrent("rotation retains delivery origin, local " + local, async ctx => {
  const { state, store, pass, build, requests, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  const keys = ["movie:329865"];
  state.signedIn = [phone];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie", 329865, "first")];
  if (local) {
    expect(alerts.claim(phone.deviceId, keys, ["first"])).toEqual(keys);
    store.put({...registration, token:token(9)});
    state.signedIn.push({...phone,deviceId:"second"});
    store.put({...registration, deviceId:"second", token:token(9)});
  }
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(1);
  const active = local ? phone : {...phone,deviceId:"replacement"};
  state.signedIn = [active];
  if (!local) {
    store.put({...registration,deviceId:active.deviceId});
    expect(alerts.claim(active.deviceId,keys,["later"])).toEqual([]);
  }
  store.put({...registration,deviceId:active.deviceId,token:token(10)});
  await pass(MINUTE,build());
  expect(requests).toHaveLength(local ? 1 : 2);
});

it.concurrent("tracks arrivals while all registrations are ambiguous", async ctx => {
  const { state, store, pass, requests } = fixture(ctx);
  state.signedIn = state.signedIn.filter(d => ["ada-phone","ben-phone"].includes(d.deviceId));
  store.put({...store.get("ada-phone")!, deviceId:"ben-phone"});
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ben = [inLibrary("Movie", 329865, "first")];
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(0);
  store.remove("ada-phone");
  await pass(2 * MINUTE);
  expect(requests).toHaveLength(1);
});

it.concurrent("an unregistered claimant reserves its destination across restart", ctx => {
  const { state, store, build } = fixture(ctx);
  const limits = {device:10,total:10,destinations:1};
  const phone = state.signedIn[0]!;
  const record = store.get(phone.deviceId)!;
  store.remove(phone.deviceId);
  const keys = ["movie:1"];
  expect(build(limits).claim(phone.deviceId,keys,["first"])).toEqual(keys);
  const alerts = build(limits);
  expect(() => alerts.claim("ada-mac",["movie:2"],["other"])).toThrow("Too many");
  store.put(record);
  alerts.registered();
  state.signedIn = [{...phone,deviceId:"new"}];
  store.put({...record,deviceId:"new"});
  expect(build(limits).claim("new",keys,["last"])).toEqual([]);
});

it.concurrent("reserves per-session space for a shared destination before sending", async ctx => {
  const { state, store, pass, build, requests } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  state.signedIn = [phone, {...phone,deviceId:"second"}];
  store.put({...registration,deviceId:"second"});
  const alerts = build({device:1,account:1,total:1});
  state.downloads = [movie];
  await pass(MINUTE,alerts);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  await pass(2*MINUTE,alerts);
  expect(requests).toHaveLength(0);
  state.signedIn = [phone];
  await pass(MINUTE,alerts);
  expect(requests).toHaveLength(1);
});

for (const joining of [true,false]) it.concurrent("guards unregistered peers until APNs answers, joining "+joining, async ctx => {
  const { state, store, pass, build, requests } = fixture(ctx);
  const limits = {device:10,total:joining ? 1 : 2};
  const alerts = build(limits);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  const keys = ["movie:329865"];
  state.signedIn = [phone,{...phone,deviceId:"peer"}];
  const register = () => store.put({...registration,deviceId:"peer",ready:false});
  if (!joining) register();
  state.downloads = [movie];
  await pass(MINUTE,alerts);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  let blocked = false;
  state.onSend = async () => {
    if (joining) { register(); alerts.registered(); }
    store.remove("peer");
    limits.total = 10;
    try { alerts.claim("peer",keys,["peer"]); }
    catch (error) { blocked = String(error).includes("pending"); }
    return {status:200};
  };
  await pass(2*MINUTE,alerts);
  expect(requests).toHaveLength(1);
  expect(blocked).toBe(true);
});

for (const early of [true,false]) it.concurrent("links replacements during delivery, removed early "+early, async ctx => {
  const { state, store, pass, build, requests, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  const keys = ["movie:329865"];
  state.signedIn = [phone];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  state.onSend = async () => {
    state.signedIn.push({...phone,deviceId:"replacement"});
    store.put({...registration,deviceId:"replacement"});
    alerts.registered();
    if (early) store.remove("replacement");
    return {status:200};
  };
  await pass(2*MINUTE);
  expect(requests).toHaveLength(1);
  store.remove("replacement");
  expect(build().claim("replacement",keys,["next"])).toEqual([]);
  expect(alerts.claim("replacement",keys,["next"])).toEqual([]);
});

for (const status of [200,500]) it.concurrent("defers unregistered claims until APNs responds "+status, async ctx => {
  const { state, store, pass, build, requests, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  const keys = ["movie:329865"];
  state.signedIn = [phone, {...phone,deviceId:"local"}];
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  let pending = false;
  state.onSend = async () => {
    try { alerts.claim("local",keys,["first"]); }
    catch (error) { pending = String(error).includes("pending"); }
    store.put({...registration,deviceId:"local"});
    alerts.registered();
    return {status};
  };
  for (let i=0; i<4 && !requests.length; i++) await pass(30*SECOND);
  expect(requests).toHaveLength(1);
  expect(pending).toBe(true);
  expect(alerts.claim("local",keys,["first"])).toEqual(status === 200 ? [] : keys);
  state.onSend = undefined;
  state.signedIn = [{...phone,deviceId:"replacement"}];
  store.put({...registration,deviceId:"replacement"});
  expect(build().claim("replacement",keys,["next"])).toEqual([]);
  store.put({...registration,deviceId:"replacement",token:token(12)});
  await pass(MINUTE,build());
  expect(requests).toHaveLength(status === 200 ? 2 : 1);
});

it.concurrent("binding another grant preserves its newer expiry", ctx => {
  const { state, store, build, alerts } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const record = store.get(phone.deviceId)!;
  const keys = ["movie:3"];
  store.remove(phone.deviceId);
  expect(alerts.claim(phone.deviceId,keys,["first"])).toEqual(keys);
  state.now += 29*86400000;
  state.signedIn = [phone,{...phone,deviceId:"second"}];
  store.put({...record,deviceId:"second"});
  expect(alerts.claim("second",keys,["late"])).toEqual(keys);
  // Binding the older numeric receipt last must not shorten the newer one.
  store.put(record);
  alerts.registered();
  state.now += 2*86400000;
  state.signedIn = [{...phone,deviceId:"third"}];
  store.put({...record,deviceId:"third"});
  expect(build().claim("third",keys,["next"])).toEqual([]);
});

it.concurrent("expiry on the final recipient read cancels delivery", async ctx => {
  const { state, requests, pass } = fixture(ctx);
  state.signedIn = state.signedIn.slice(0,1);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  await pass(MINUTE);
  let reads = 0;
  state.onLibrary = async () => {
    state.devices = () => ++reads === 1 ? state.signedIn : [];
  };
  await pass(30*SECOND);
  expect(reads).toBe(2);
  expect(requests).toHaveLength(0);
});

it.concurrent("a capped secondary recipient cannot corrupt history on restart", async ctx => {
  const { state, store, build, pass, requests, stateDir } = fixture(ctx);
  const phone = state.signedIn[0]!;
  const registration = store.get(phone.deviceId)!;
  state.signedIn = [phone];
  state.downloads = [movie];
  await pass(MINUTE);
  const pathToHistory = path.join(stateDir,"ready-alerts.json");
  const history = JSON.parse(readFileSync(pathToHistory,"utf8"));
  const key = "movie:329865";
  const length = Math.ceil(1440*MINUTE / READY_CHECK_MS) + 1;
  const destinations = Array.from({length}, (_,i) => i.toString(16).padStart(64,"0"));
  history.told[key] = { [phone.deviceId]: {at:state.now,destinations} };
  writeFileSync(pathToHistory,JSON.stringify(history));
  state.signedIn.push({...phone,deviceId:"second"});
  store.put({...registration,deviceId:"second"});
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"first")];
  await pass(2*MINUTE,build());
  expect(requests).toHaveLength(1);
  expect(build().claim("second",[key],["after"])).toEqual([]);
});

for (const restart of [true,false]) it.concurrent("a shared local delivery survives deregistration, restart " + restart, ctx => {
  const { store, build, alerts } = fixture(ctx);
  const keys = ["movie:1"];
  store.put({...store.get("ada-phone")!,deviceId:"ada-mac"});
  const limited = build({device:1,account:1,total:1});
  expect(() => limited.claim("ada-phone",keys,["early"])).toThrow("Too many");
  expect(alerts.claim("ada-phone",keys,["first"])).toEqual(keys);
  store.remove("ada-mac");
  expect((restart ? build() : alerts).claim("ada-mac",keys,["later"])).toEqual([]);
});

it.concurrent("a local-only phone can announce after two minutes even across restart", ctx => {
  const { state, store, build, alerts } = fixture(ctx);
  const keys = ["movie:329865"];
  expect(alerts.claim("ada-phone", keys, ["first"])).toEqual(keys);
  store.remove("old-app");
  const claim = () => build().claim("old-app", keys, ["second"]);
  expect(claim).toThrow("pending");
  state.now += 119999;
  expect(claim).toThrow("pending");
  state.now++;
  expect(claim()).toEqual(keys);
  expect(claim()).toEqual(keys);
});

it.concurrent("tracks successive arrivals for a local-only viewer", async ctx => {
  const { state, store, alerts, pass } = fixture(ctx);
  for (const record of store.list()) store.remove(record.deviceId);
  const keys = ["series:403294"];
  for (const id of ["one","two","three"]) {
    state.downloads = [show];
    await pass(MINUTE);
    state.downloads = [];
    await pass(MINUTE);
    expect(alerts.claim("ada-phone", keys, [id])).toEqual(keys);
  }
});

it.concurrent("keeps a local claim while the same download is still listed", async ctx => {
  const { state, store, alerts, pass } = fixture(ctx);
  for (const record of store.list()) store.remove(record.deviceId);
  const keys = ["series:403294"];
  state.downloads = [show];
  await pass(MINUTE);
  expect(alerts.claim("ada-phone",keys,["one"])).toEqual(keys);
  await pass(MINUTE);
  expect(alerts.claim("ada-phone",keys,["two"])).toEqual([]);
});

it.concurrent("persists the first accepted push while the second is still in flight", async ctx => {
  const { state, pass, build, requests } = fixture(ctx);
  state.downloads = [movie];
  await pass(MINUTE);
  state.downloads = [];
  state.libraries.ada = [inLibrary("Movie",329865,"new")];
  let resume!: (result:ApnsResult)=>void;
  const pending = new Promise<ApnsResult>(resolve => { resume = resolve; });
  let started!: ()=>void;
  const sending = new Promise<void>(resolve => { started = resolve; });
  state.onSend = async () => {
    if (requests.length === 1) return {status:200};
    started();
    return pending;
  };
  const sweep = pass(90 * SECOND);
  try {
    await sending;
    await new Promise(resolve => setImmediate(resolve));
    const recipient = requests[0]!.token === token(0) ? "ada-phone" : "ada-mac";
    expect(build().claim(recipient,["movie:329865"],["later"])).toEqual([]);
  } finally {
    resume({status:200});
    await sweep;
  }
});
