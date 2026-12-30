import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { ApnsRequest } from "../src/apns.js";
import { createSignInAlertSender, createSignInAlertStore } from "../src/sign-in-alerts.js";
import { createVpnAlerts } from "../src/vpn-alerts.js";
import type { VpnCheckId } from "../src/types.js";

function fixture({ onTestFinished }: { onTestFinished: (cleanup: () => void) => void }) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "vpn-alerts-"));
  onTestFinished(() => rmSync(stateDir, { recursive: true, force: true }));
  const store = createSignInAlertStore({stateDir});
  const ids: VpnCheckId[] = ["tunnel_exit","kill_switch","dns","ipv6","firewall_exception"];
  const requests: ApnsRequest[] = [];
  const now = Date.UTC(2026, 11, 20);
  const state = { fail: "" as VpnCheckId | "" | "offline", age: 0, reject: "", stale: undefined as undefined | (() => void) };
  for (const [index,deviceId] of ["phone","computer","tv","revoked","duplicate"].entries()) {
    store.put({deviceId, vpnOnly:deviceId === "computer", registeredAt: now, bundleId:"com.malpern.churn", environment:"production",
      token: (index === 4 ? "00" : "0" + index).repeat(32)});
  }
  const build = () => createVpnAlerts({
    stateDir, store, log: () => {}, resetSigner: () => {}, now: () => now,
    deviceKind: (id) => id === "revoked" ? undefined : id === "duplicate" ? "phone" : id,
    probe: async () => {
      if (state.fail === "offline") throw Error("offline");
      return {checkedAt:new Date(now - state.age).toISOString(), secure: !state.fail,
        checks: ids.map(id => ({id, passed: id !== state.fail, detail: "", label: id}))};
    },
    sender: { close: () => {}, send: async (request) => {
      requests.push(request);
      if (state.stale) { state.stale(); return {status:410}; }
      return {status:request.token === state.reject ? 503 : 200};
    }},
  });
  return {state, requests, build, store, check:build().check};
}

it.concurrent("pages registered phones and computers once, survives restart and clears only after verification", async (ctx) => {
  const {state,requests,check,build} = fixture(ctx);
  await check();
  state.fail = "tunnel_exit";
  await check();
  expect(requests).toHaveLength(0);
  await check();
  expect(requests.map(r=>r.token).sort()).toEqual(["00".repeat(32),"01".repeat(32)]);
  expect(requests[0]?.headers["apns-push-type"]).toBe("alert");
  expect(requests[0]?.payload).toMatchObject({churnVpn:"unknown"});
  const restarted = build();
  await restarted.check();
  await restarted.check();
  state.fail = "";
  state.age = 500_000;
  await restarted.check();
  expect(requests).toHaveLength(2);
  state.age = 0;
  await restarted.check();
  await restarted.check();
  expect(requests).toHaveLength(4);
  expect(requests[3]?.payload).toMatchObject({churnVpn:"clear"});
});

it.concurrent("alerts on an unavailable agent and escalates an isolation failure immediately", async (ctx) => {
  const {state,requests,check} = fixture(ctx);
  state.fail = "offline";
  await check(); await check();
  expect(requests).toHaveLength(2);
  state.fail = "kill_switch";
  await check();
  expect(requests[2]?.payload).toMatchObject({churnVpn:"unsafe"});
  await check();
  expect(requests).toHaveLength(4);
});

it.concurrent("marks VPN warnings time sensitive on both platforms and keeps recovery quiet", async (ctx) => {
  const { state, requests, check } = fixture(ctx);
  state.fail = "tunnel_exit";
  await check();
  expect(requests).toHaveLength(0);
  await check();
  state.fail = "kill_switch";
  await check();
  state.fail = "";
  await check();

  expect(requests).toHaveLength(6);
  for (const token of ["00".repeat(32), "01".repeat(32)]) {
    const pushes = requests.filter((request) => request.token === token);
    expect(pushes.map((request) => request.payload)).toMatchObject([
      { churnVpn: "unknown", aps: { "interruption-level": "time-sensitive", sound: "default" } },
      { churnVpn: "unsafe", aps: { "interruption-level": "time-sensitive", sound: "default" } },
      { churnVpn: "clear" },
    ]);
    expect(pushes[2]?.payload).not.toHaveProperty("aps.interruption-level");
    expect(pushes[2]?.payload).not.toHaveProperty("aps.sound");
  }
});

it.concurrent("retries only the rejected target", async (ctx) => {
  const {state,requests,check} = fixture(ctx);
  state.fail = "dns"; state.reject = "00".repeat(32);
  await check();
  expect(requests).toHaveLength(2);
  state.reject = "";
  await check(); await check();
  expect(requests).toHaveLength(3);
  expect(requests[2]?.token).toBe("00".repeat(32));
});

it.concurrent("the Mac VPN registration does not add a TV pairing prompt", async (ctx) => {
  const {store} = fixture(ctx);
  const sent:string[] = [];
  const alerts = createSignInAlertSender({
    store, approver: id => (id === "computer" || id === "phone" ? { name: "Ada", isAdmin: false } : undefined), now: () => 1000,
    sender:{ close:()=>{}, send: async r => { sent.push(r.token); return {status:200}; }},
  });
  await alerts.deviceWaiting({code:"123", deviceName:"Test", deviceKind:"tv", expiresAt:5000});
  expect(sent).toEqual(["00".repeat(32)]);
  expect(store.get("computer")).toBeDefined();
});

for (const kind of ["sign-in", "vpn"]) it.concurrent(kind + " rejection preserves the replacement ready registration", async ctx => {
  const { store, state, check } = fixture(ctx);
  for (const device of store.list()) if (device.deviceId !== "phone") store.remove(device.deviceId);
  const replacement = { ...store.get("phone")!, ready: true, bundleId: "com.malpern.corrected" };
  let sends = 0;
  state.stale = () => { sends++; store.put(replacement); };
  if (kind === "vpn") {
    state.fail = "kill_switch";
    await check();
  } else {
    const now = Date.UTC(2026, 11, 20);
    const alerts = createSignInAlertSender({
      now: () => now,
      store, approver: () => ({ name: "Ada", isAdmin: true }),
      sender: { close: () => {}, send: async () => { state.stale?.(); return { status: 410 }; } },
    });
    await alerts.deviceWaiting({ code: "ABC123", deviceKind: "tv", deviceName: "TV", expiresAt: now + 60000 });
  }
  expect(sends).toBe(1);
  expect(store.get("phone")).toEqual(replacement);
});
