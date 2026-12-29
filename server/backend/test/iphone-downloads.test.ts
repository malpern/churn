import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { AppConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import { createContractChecker } from "./support/api-contract-check.js";

async function fixture() {
  const contract = createContractChecker();
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-inbox-"));
  let clock = 0;
  const start = () => buildServer({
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
  } as unknown as AppConfig, { onResponse: contract.check, inboxClock: () => clock });
  let app = await start();
  const file = path.join(serverDir, "state", "iphone-downloads.json");
  const restart = async (corrupt?: string) => {
    await app.close();
    if (corrupt) writeFileSync(file, corrupt);
    app = await start();
  };
  onTestFinished(async () => {
    await app.close();
    rmSync(serverDir, { recursive: true, force: true });
    contract.assertClean();
  });
  const device = (id: string, deviceKind: "phone" | "computer" | "tv") => {
    const session = app.sessionStore.create({ id, name: id, isAdmin: false }, "fake", {
      kind: "device", deviceKind, deviceName: deviceKind,
    });
    return { authorization: "Bearer " + session.cookieValue };
  };
  const url = "/api/v1/iphone-downloads";
  const get = (headers: ReturnType<typeof device>) => app.inject({ method: "GET", url, headers });
  const send = (headers: ReturnType<typeof device>, phoneId: string, itemIds: string[]) =>
    app.inject({ method: "POST", url, headers, payload: { phoneId, itemIds } });
  const inbox = (headers: ReturnType<typeof device>, received: string[] = []) =>
    app.inject({ method: "POST", url: url + "/inbox", headers, payload: { received } });
  return { app, restart, file, advance: (ms: number) => { clock += ms; }, device, get, send, inbox, mac: device("a", "computer"), phone: device("a", "phone") };
}

it("keeps each queue on the chosen paired phone of the same account", async () => {
  const { app, device, get, send, inbox, mac, phone } = await fixture();
  const other = device("b", "computer"), second = device("a", "phone");
  expect((await inbox(phone)).json()).toEqual({ phoneId: expect.any(String), requests: [] });
  const target = (await get(mac)).json().phones[0].id;
  expect((await get(other)).json().phones).toEqual([]);
  expect((await send(other, target, ["m"])).statusCode).toBe(404);
  expect((await send(device("a", "tv"), target, ["m"])).statusCode).toBe(403);
  expect((await inbox(mac)).statusCode).toBe(403);
  expect((await send(mac, target, ["../m"])).statusCode).toBe(400);
  expect((await send(mac, target, ["m", "n", "m"])).statusCode).toBe(204);
  expect((await inbox(second)).json().requests).toEqual([]);
  const first = (await inbox(phone)).json().requests;
  expect(first.map((r: { itemId: string }) => r.itemId)).toEqual(["m", "n"]);
  await inbox(second, [first[0].id]);
  expect((await inbox(phone)).json().requests).toEqual(first);
  await inbox(phone, [first[0].id]);
  await send(mac, target, ["m"]);
  expect((await inbox(phone, [first[0].id])).json().requests).toHaveLength(2);
  app.sessionStore.destroy(phone.authorization.slice(7));
  expect((await send(mac, target, ["m"])).statusCode).toBe(404);
  expect((await get(mac)).json().phones).toHaveLength(1);
});

it("does not lose concurrent sends or partially accept an oversized queue", async () => {
  const { get, send, inbox, mac, phone } = await fixture();
  await inbox(phone);
  const target = (await get(mac)).json().phones[0].id;
  await Promise.all([send(mac, target, ["a"]), send(mac, target, ["b"])]);
  expect((await send(mac, target, Array.from({length: 50}, (_, i) => String(i)))).statusCode).toBe(409);
  expect((await inbox(phone)).json().requests).toHaveLength(2);
});

it("persists pending requests and receipts across restarts", async () => {
  const { restart, phone, mac, send, inbox } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  await send(mac, target, ["a", "b"]);
  await restart();
  const entries = (await inbox(phone)).json().requests;
  expect(entries).toHaveLength(2);
  await inbox(phone, [entries[0].id]);
  await restart();
  expect((await inbox(phone)).json().requests).toEqual([entries[1]]);
});

it("leaves unreadable queue data alone and isolates the failure", async () => {
  const { restart, file, phone, inbox } = await fixture();
  await restart("bad");
  expect((await inbox(phone)).statusCode).toBe(503);
  expect(readFileSync(file, "utf8")).toBe("bad");
});

it("expires outstanding requests after exactly two weeks", async () => {
  const { advance, mac, send, phone, inbox } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  expect((await send(mac, target, [])).statusCode).toBe(400);
  expect((await send(mac, target, Array.from({ length: 50 }, (_, i) => String(i)))).statusCode).toBe(204);
  advance(14 * 86400_000 - 1);
  expect((await send(mac, target, ["new"])).statusCode).toBe(409);
  advance(1);
  expect((await send(mac, target, ["new"])).statusCode).toBe(204);
  expect((await inbox(phone)).json().requests).toEqual([{ id: expect.any(String), itemId: "new" }]);
});

it("rejects invalid stored receipts without dropping data", async () => {
  const { restart, file, phone, inbox } = await fixture();
  const invalid = JSON.stringify([{ id: randomUUID(), seen: 1, device: "d", userId: "a", requests: [{ id: "bad", itemId: "m", created: 0 }] }]);
  await restart(invalid);
  expect((await inbox(phone)).statusCode).toBe(503);
  expect(readFileSync(file, "utf8")).toBe(invalid);
});

it("never publishes a failed write and accepts the next edit", async () => {
  const { restart, file, mac, send, phone, inbox } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  await send(mac, target, ["a"]);
  const backup = file + ".original";
  renameSync(file, backup);
  mkdirSync(file);
  expect((await send(mac, target, ["b"])).statusCode).toBe(500);
  rmSync(file, { recursive: true });
  renameSync(backup, file);
  expect((await send(mac, target, ["c"])).statusCode).toBe(204);
  await restart();
  expect((await inbox(phone)).json().requests.map((r: { itemId: string }) => r.itemId)).toEqual(["a", "c"]);
});

it("renews the lifetime of a repeated selection without duplicating it", async () => {
  const { advance, mac, send, phone, inbox } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  await send(mac, target, ["a", "b"]);
  advance(14 * 86400_000 - 1);
  await send(mac, target, ["a"]);
  advance(1);
  expect((await inbox(phone)).json().requests).toEqual([{ id: expect.any(String), itemId: "a" }]);
});

it("refuses ambiguous receipts in stored queues", async () => {
  const { restart, phone, inbox } = await fixture();
  const id = randomUUID();
  const requests = ["a", "b"].map(itemId => ({ id, itemId, created: 0 }));
  await restart(JSON.stringify([{ id: randomUUID(), seen: 1, device: "d", userId: "a", requests }]));
  expect((await inbox(phone)).statusCode).toBe(503);
});

it("does not let a late cancellation consume a fresh selection", async () => {
  const { mac, phone, inbox, send } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  await send(mac, target, ["a"]);
  const old = (await inbox(phone)).json().requests[0].id;
  await send(mac, target, ["a"]);
  expect((await inbox(phone, [old])).json().requests).toEqual([{ itemId: "a", id: expect.not.stringMatching(old) }]);
});

it("rejects duplicate phone and device identities on disk", async () => {
  const { restart, phone, inbox } = await fixture();
  const p = { id: randomUUID(), seen: 1, device: "d", userId: "one", requests: [] };
  for (const duplicate of [{ ...p, device: "e" }, { ...p, id: randomUUID() }]) {
    await restart(JSON.stringify([p, duplicate]));
    expect((await inbox(phone)).statusCode).toBe(503);
  }
});

it("leaves an oversized saved queue untouched", async () => {
  const { restart, phone, inbox, file } = await fixture();
  const requests = Array.from({length: 51}, (_, i) => ({
    id: randomUUID(), itemId: String(i), created: 0,
  }));
  const invalid = JSON.stringify([{ id: randomUUID(), seen: 1, device: "d", userId: "a", requests }]);
  await restart(invalid);
  expect((await inbox(phone)).statusCode).toBe(503);
  expect(readFileSync(file, "utf8")).toBe(invalid);
});

it.each(["phone", "computer"])("rejects a revoked %s after initial authentication", async kind => {
  const { app, phone, mac, inbox, send } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  const store = app.sessionStore;
  const get = store.get.bind(store);
  const revoked = (kind === "phone" ? phone : mac).authorization.slice(7);
  store.get = value => {
    const record = get(value);
    if (value === revoked) store.destroy(value);
    return record;
  };
  const response = kind === "phone" ? await inbox(phone) : await send(mac, target, ["m"]);
  expect(response.statusCode).toBe(401);
});

it("rejects malformed UUIDs of the right length", async () => {
  const { inbox, phone } = await fixture();
  expect((await inbox(phone, ["x".repeat(36)])).statusCode).toBe(400);
});

it("rejects damaged phone identifiers and preserves the file", async () => {
  const { restart, file, phone, inbox } = await fixture();
  const invalid = JSON.stringify([{ id: "", device: "d", userId: "a", requests: [], seen: 1 }]);
  await restart(invalid);
  expect((await inbox(phone)).statusCode).toBe(503);
  expect(readFileSync(file, "utf8")).toBe(invalid);
});

it("hides a stale phone until it checks in again without losing fresh requests", async () => {
  const { phone, inbox, advance, mac, send, get } = await fixture();
  const target = (await inbox(phone)).json().phoneId;
  advance(29 * 86400_000);
  expect((await send(mac, target, ["x"])).statusCode).toBe(204);
  advance(86400_000);
  expect((await get(mac)).json().phones).toEqual([]);
  expect((await send(mac, target, ["y"])).statusCode).toBe(404);
  expect((await inbox(phone)).json().requests).toEqual([{ id: expect.any(String), itemId: "x" }]);
  expect((await get(mac)).json().phones[0].id).toBe(target);
});

it("does not advertise stale phones when recording a check-in fails", async () => {
  const { phone, inbox, advance, mac, get, file } = await fixture();
  await inbox(phone);
  advance(31 * 86400_000);
  renameSync(file, file + ".original");
  mkdirSync(file);
  expect((await inbox(phone)).statusCode).toBe(500);
  expect((await get(mac)).json().phones).toEqual([]);
});
