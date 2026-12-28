import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it, onTestFinished } from "vitest";

import { householdQuality } from "../src/download-quality.js";
import { buildServer } from "../src/server.js";
import { buildOpenApi, OPENAPI_PATH } from "../scripts/openapi.js";
import { createContractChecker } from "./support/api-contract-check.js";
import type { AppConfig } from "../src/config.js";

describe("the API contract", () => {
  it("is up to date: openapi.json matches the route table and the types", async () => {
    const committed = readFileSync(OPENAPI_PATH, "utf8");
    expect(
      committed === await buildOpenApi(),
      "server/openapi.json is stale. Run `npm run api:generate` in server/ and commit the result.",
    ).toBe(true);
  }, 30_000);

  it("describes every route the server registers, including deployment routes", async () => {
    const registered: string[] = [];
    const config = testConfig();
    const app = await buildServer(config, {
      onRoute: (route) => {
        for (const method of [route.method].flat()) {
          if (method !== "HEAD" && route.url.startsWith("/api/")) registered.push(`${method} ${route.url}`);
        }
      },
    });
    await app.close();

    const known = new Set(operations().map(({ method, path }) => `${method} ${path}`));
    const served = [...new Set(registered.map((route) => route.replace("/*", "/:path")))].sort();
    const missing = served.filter((route) => !known.has(route));
    expect(missing, "Add schemas for these routes").toEqual([]);
    const gone = [...known].filter((route) => !served.includes(route));
    expect(gone, "These routes are in the API contract but no longer served").toEqual([]);
  });

  it("lets anyone call the routes it marks public, on both paths", async () => {
    const app = await buildServer(testConfig());
    for (const route of operations().filter((entry) => entry.isPublic && entry.method === "GET")) {
      for (const url of [route.path, route.path.replace(/^\/api\//, "/api/v1/")]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, `${url} should not need a sign-in`).not.toBe(401);
      }
    }
    const signedOut = await app.inject({ method: "GET", url: "/api/v1/library" });
    expect(signedOut.statusCode).toBe(401);
    await app.close();
  });

  it("catches a response that does not match its type", () => {
    const checker = createContractChecker();
    checker.check({
      method: "GET",
      route: "/api/health",
      statusCode: 200,
      contentType: "application/json; charset=utf-8",
      payload: JSON.stringify({ status: "ok" }),
    });
    checker.check({
      method: "GET",
      route: "/api/library",
      statusCode: 200,
      contentType: "application/json",
      payload: JSON.stringify({ source: "jellyfin", state: "ok", items: [{ id: 1 }], total: 1, extra: true }),
    });
    checker.check({
      method: "GET",
      route: "/api/library",
      statusCode: 500,
      contentType: "application/json",
      payload: JSON.stringify({ message: "not the envelope" }),
    });
    expect(checker.checked).toBe(3);
    expect(() => checker.assertClean()).toThrow(/GET \/api\/library 200[\s\S]*GET \/api\/library 500/);
    expect(() => checker.assertClean()).not.toThrow();
  });
});

/** A config whose state lives in a fresh temporary directory per call. */
function testConfig(): AppConfig {
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-contract-"));
  onTestFinished(() => rmSync(serverDir, { recursive: true, force: true }));
  return {
    host: "127.0.0.1",
    port: 0,
    serverDir,
    frontendDist: "/nonexistent",
    requestTimeoutMs: 100,
    releaseTimeoutMs: 100,
    searchTimeoutMs: 100,
    sessionTtlMs: 60_000,
    stateDir: path.join(serverDir, "state"),
    cookieSecure: "auto",
    jellyfinPublicUrl: "http://jellyfin.test:8096",
    jellyfinPublicUrlExplicit: true,
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test:8096" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test:8989" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test:7878" },
    },
    qbittorrent: { url: "http://qbittorrent.test:8080" },
    prowlarr: { url: "http://prowlarr.test:9696" },
    introdb: { url: "https://api.introdb.test", timeoutMs: 100 },
    vpn: { statusUrl: "http://vpn-status.test:8098", timeoutMs: 100 },
  } as unknown as AppConfig;
}

function operations() {
  const document = JSON.parse(readFileSync(OPENAPI_PATH, "utf8")) as {
    paths: Record<string, Record<string, { security?: unknown[] }>>;
  };
  return Object.entries(document.paths).flatMap(([url, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({
      method: method.toUpperCase(),
      path: "/api" + url.replace(/\{(\w+)\}/g, ":$1"),
      isPublic: operation.security?.length === 0,
    })),
  );
}

describe("household download quality", () => {
  it("can make the first write before other stores have started", () => {
    const { stateDir } = testConfig();
    const store = householdQuality(stateDir);
    store.write("saveSpace");
    expect(householdQuality(stateDir).read()).toBe("saveSpace");
  });

  it("keeps the server available when the preference cannot be read", () => {
    const warnings: string[] = [];
    const { stateDir } = testConfig();
    const store = householdQuality(stateDir, (message) => warnings.push(message));
    store.write("automatic");
    const bad = householdQuality(path.join(stateDir, "download-quality"), (message) => warnings.push(message));
    expect(bad.read()).toBe("automatic");
    expect(warnings).toHaveLength(1);
  });

  it("shares the choice across devices and restarts, without changing another household", async () => {
    const config = testConfig();
    config.qbittorrent.apiKey = "test";
    const url = "/api/v1/settings/download-quality";
    const open = async (settings: AppConfig) => {
      const server = await buildServer(settings);
      const device = (id: string) => ({
        authorization: `Bearer ${server.sessionStore.create({ id, name: id, isAdmin: false }, "fake", {
          kind: "device", deviceId: id, deviceKind: id === "first" ? "tv" : "phone",
        }).cookieValue}`,
      });
      return { server, one: device("first"), two: device("second") };
    };
    const { server, one, two } = await open(config);
    try {
      expect((await server.inject({ method: "GET", url })).statusCode).toBe(401);
      const read = () => server.inject({ method: "GET", url, headers: two });
      expect((await read()).json()).toEqual({ downloadQuality: "automatic" });
      const write = (downloadQuality: string) => server.inject({
        method: "PUT", url, headers: one, payload: { downloadQuality },
      });
      for (const value of ["saveSpace", "automatic", "bestQuality"]) {
        expect((await write(value)).statusCode).toBe(200);
        expect((await read()).json()).toEqual({ downloadQuality: value });
      }
      expect((await write("other")).statusCode).toBe(400);
    } finally {
      await server.close();
    }
    for (const settings of [config, testConfig()]) {
      const again = await open(settings);
      try {
        const result = await again.server.inject({ method: "GET", url, headers: again.one });
        expect(result.json().downloadQuality).toBe(settings === config ? "bestQuality" : "automatic");
        if (settings !== config) {
          const denied = await again.server.inject({
            method: "PUT", url, headers: again.two, payload: { downloadQuality: "saveSpace" },
          });
          expect(denied.statusCode).toBe(403);
        }
      } finally {
        await again.server.close();
      }
    }
  });
});
