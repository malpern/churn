import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { API_FEATURES, routeUrlFor, unsupportedVersion } from "../src/api-version.js";
import { SESSION_COOKIE_NAME } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildServer } from "./support/build-server.js";

async function testServer(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-version-"));
  const server = buildServer(
    loadConfig({ serverDir, env: {}, readDotEnv: false, detectLan: () => undefined }),
  );
  onTestFinished(async () => {
    try {
      await (await server).close();
    } finally {
      rmSync(serverDir, { recursive: true, force: true });
    }
  });
  return server;
}

describe("API discovery", () => {
  it("serves the same uncached capabilities before login on both paths", async ({ onTestFinished }) => {
    const app = await testServer(onTestFinished);
    const meta = await app.inject("/api/meta");
    const versioned = await app.inject("/api/v1/meta?probe=1");
    for (const response of [meta, versioned]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(meta.json()).toEqual(versioned.json());
    expect(meta.json()).toEqual({
      api: { current: 1, versions: [1] },
      features: [...API_FEATURES],
    });
    // Apps check for these by name, so none may disappear.
    expect(meta.json().features).toEqual(expect.arrayContaining(
      ["device-pairing", "device-approval", "playback", "playback-client-tvos", "profiles", "release-search", "requests", "stats", "vpn-check"],
    ));
  });

  it("keeps the same session and origin checks on v1", async ({ onTestFinished }) => {
    const app = await testServer(onTestFinished);
    expect((await app.inject("/api/v1/auth/session")).json()).toEqual({ authenticated: false });
    const library = await app.inject("/api/v1/library");
    expect(library.statusCode).toBe(401);
    expect(library.json().error.code).toBe("unauthenticated");
    const crossOrigin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { origin: "https://other.example" },
    });
    expect(crossOrigin.statusCode).toBe(403);
    expect(crossOrigin.json().error.code).toBe("cross_origin_request");
  });

  it("shares the dashboard session without falling back for unsupported versions", async ({ onTestFinished }) => {
    const app = await testServer(onTestFinished);
    const user = { id: "test", name: "Test", isAdmin: false };
    const { cookieValue } = app.sessionStore.create(user, "fake-jellyfin-token");
    const cookies = { [SESSION_COOKIE_NAME]: cookieValue };
    const session = await app.inject({ url: "/api/auth/session", cookies });
    const versioned = await app.inject({ url: "/api/v1/auth/session", cookies });
    // Each request renews the idle deadline, so compare the identity.
    for (const response of [session, versioned]) {
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ authenticated: true, user, kind: "direct" });
    }
    const unknown = await app.inject({ url: "/api/v2/meta", cookies });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error.code).toBe("unsupported_api_version");
  });

  it("rewrites only a complete version prefix and preserves the query verbatim", () => {
    expect(routeUrlFor("/api/v1/search?q=a%26b&next=/api/v1/")).toBe("/api/search?q=a%26b&next=/api/v1/");
    for (const url of ["/api/v2/meta", "/api/v10/meta", "/api/v01/meta", "/api/v1x/meta", "/api/meta", "/v1/"]) {
      expect(routeUrlFor(url)).toBe(url);
    }
  });
});

describe("versioned API paths", () => {
  it("route /api/v1/... to the same handlers as /api/...", () => {
    expect(routeUrlFor("/api/v1/library")).toBe("/api/library");
    expect(routeUrlFor("/api/v1/search?q=dune&x=1")).toBe("/api/search?q=dune&x=1");
    expect(routeUrlFor("/api/v1/library/shows/sonarr/12")).toBe("/api/library/shows/sonarr/12");
    expect(routeUrlFor("/api/v1")).toBe("/api");
  });

  it("leave everything else alone", () => {
    expect(routeUrlFor("/api/library")).toBe("/api/library");
    expect(routeUrlFor("/api/v1x/library")).toBe("/api/v1x/library");
    expect(routeUrlFor("/api/v2/library")).toBe("/api/v2/library");
    expect(routeUrlFor("/assets/v1/app.js")).toBe("/assets/v1/app.js");
  });

  it("name a version the server doesn't serve", () => {
    expect(unsupportedVersion("/api/v2/library")).toBe(2);
    expect(unsupportedVersion("/api/v0/meta?x")).toBe(0);
    expect(unsupportedVersion("/api/v1/library")).toBeUndefined();
    expect(unsupportedVersion("/api/library")).toBeUndefined();
  });
});
