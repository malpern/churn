import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { AppConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import { createContractChecker } from "./support/api-contract-check.js";

async function fixture() {
  const contract = createContractChecker();
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-inbox-"));
  const app = await buildServer({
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
  } as unknown as AppConfig, { onResponse: contract.check });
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
  return { app, device, get, send, inbox, mac: device("a", "computer"), phone: device("a", "phone") };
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
