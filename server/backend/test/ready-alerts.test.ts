import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

import {createMemorySessionStore} from "../src/auth.js";
import type { ApnsRequest, ApnsResult } from "../src/apns.js";
import { createReadyAlerts } from "../src/ready-alerts.js";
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
  const answers: (ApnsResult | Promise<ApnsResult>)[] = [];
  const state = {
    devices: undefined as undefined | (() => {deviceId:string; userId:string; accessToken:string; deviceKind:string}[]),
    onLibrary: undefined as undefined | (() => Promise<void>),
    now: START,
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
  const build = () => createReadyAlerts({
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
    sender: { close: () => {}, send: async (request) => { requests.push(request); return answers.shift() ?? { status: 200 }; } },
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

it.concurrent("replays a lost local claim only to its request on that device after restart",ctx=>{
  const {alerts,build}=fixture(ctx);
  const keys=["movie:329865"];
  const ids=["f276f860-3e21-456c-a263-5436ab459327"];
  expect(alerts.claim("ada-phone",keys,ids)).toEqual(keys);
  const next=build();
  expect(next.claim("ada-phone",keys,ids)).toEqual(keys);
  expect(next.claim("ada-phone",keys,["f276f860-3e21-456c-a263-5436ab459328"])).toEqual([]);
  expect(next.claim("ada-phone",keys)).toEqual([]);
  expect(next.claim("ada-mac",keys)).toEqual(keys);
  expect(next.claim("ada-mac",keys,ids)).toEqual([]);
});

it.concurrent("a replay cannot consume the next download of the same title",async ctx=>{
  const {alerts,build,state,pass}=fixture(ctx);
  const keys=["movie:329865"];
  const ids=["f276f860-3e21-456c-a263-5436ab459327"];
  expect(alerts.claim("ada-phone",keys,ids)).toEqual(keys);
  expect(alerts.claim("ada-phone",keys,ids.map(id=>id.toUpperCase()))).toEqual(keys);
  state.downloads=[movie];
  await pass(MINUTE);
  const next=build();
  expect(next.claim("ada-phone",keys,ids)).toEqual(keys);
  expect(next.claim("ada-phone",keys,["f276f860-3e21-456c-a263-5436ab459328"])).toEqual(keys);
});

it.concurrent("rejects an unsaved claim and permits retry after restart", ctx=>{
  const {alerts,stateDir,build}=fixture(ctx);
  const target=path.join(stateDir,"ready-alerts.json");
  mkdirSync(target);
  const claim=()=>alerts.claim("ada-phone",["movie:1"],["first"]);
  expect(claim).toThrow();
  rmSync(target,{recursive:true});
  expect(alerts.claim("ada-phone",["movie:1"],["second"])).toEqual(["movie:1"]);
  expect(build().claim("ada-phone",["movie:1"],["first"])).toEqual([]);
});

it.concurrent("one device at its limit cannot evict other decisions",async ctx=>{
  const {alerts,state,pass,build}=fixture(ctx);
  const keys=["movie:329865"];
  expect(alerts.claim("ada-phone",keys,["first"])).toEqual(keys);
  for(let i=0;i<50;i++){
    const batch=Array.from({length:200},(_,j)=>"movie:"+(200*i+j));
    alerts.claim("ada-mac",batch,batch);
  }
  expect(()=>alerts.claim("ada-mac",["movie:10001"],["extra"])).toThrow();
  state.downloads=[movie];
  await pass(MINUTE);
  const next=build();
  expect(next.claim("ada-phone",keys,["first"])).toEqual(keys);
  expect(next.claim("ada-phone",keys,["second"])).toEqual(keys);
  expect(next.claim("ada-mac",["movie:1"],["movie:1"])).toEqual(["movie:1"]);
});

it.concurrent("retries the same claim after a pending push fails",async ctx=>{
  const {state,answers,alerts,pass,requests}=fixture(ctx);
  state.signedIn=state.signedIn.slice(0,1);
  state.downloads=[movie];
  await pass(MINUTE);
  state.downloads=[];
  state.libraries.ada=[inLibrary("Movie",329865,new Date(state.now).toISOString())];
  let complete!:(value:ApnsResult)=>void;
  answers.push(new Promise(resolve=>{complete=resolve}));
  await pass(SECOND);
  state.now+=10*MINUTE;
  const checking=alerts.check();
  const claim=()=>alerts.claim("ada-phone",["movie:329865"],["attempt"]);
  try {
    for(let i=0;i<100 && !requests.length;i++) await Promise.resolve();
    expect(requests).toHaveLength(1);
    expect(claim).toThrow(/retry/i);
  } finally { complete({status:503}); await checking; }
  expect(claim()).toEqual(["movie:329865"]);
  expect(claim()).toEqual(["movie:329865"]);
});

for (const change of ["logout","person","session","registration"]) it.concurrent("checks the recipient after a suspended read: "+change,async ctx=>{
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
  resume();
  await checking;
  expect(requests).toHaveLength(0);
});

it.concurrent("expires a previous announcement without an activity check",ctx=>{
  const {alerts,state}=fixture(ctx);
  const key=["movie:329865"];
  expect(alerts.claim("ada-phone",key,["old"])).toEqual(key);
  state.now+=31*24*60*MINUTE;
  expect(alerts.claim("ada-phone",key,["next"])).toEqual(key);
  expect(alerts.claim("ada-phone",key,["next"])).toEqual(key);
  expect(alerts.claim("ada-phone",key,["different"])).toEqual([]);
});

it.concurrent("bounds legacy and mixed title claims without losing replay",ctx=>{
  const {alerts}=fixture(ctx);
  const claim=()=>alerts.claim("ada-phone",["movie:0"],["original"]);
  expect(claim()).toEqual(["movie:0"]);
  for(let i=0;i<100;i++) alerts.claim("ada-phone",Array.from({length:100},(_,j)=>"movie:"+(100*i+j)));
  expect(()=>alerts.claim("ada-phone",["movie:10001"])).toThrow(/too many/i);
  expect(()=>alerts.claim("ada-phone",["movie:10002"],["new"])).toThrow(/too many/i);
  expect(claim()).toEqual(["movie:0"]);
  expect(alerts.claim("ada-mac",["movie:10001"])).toEqual(["movie:10001"]);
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
