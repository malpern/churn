import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import type { AuthContext } from "../src/auth.js";
import type { AppConfig } from "../src/config.js";
import { mediaOwnerTag } from "../src/direct-grab.js";
import { createReleaseEventStore } from "../src/release-events.js";
import { registerActivityRoutes } from "../src/routes/activity.js";
import { registerModels } from "../src/schemas/common.js";

async function noticesFor(id: string, isAdmin: boolean): Promise<string[]> {
  const events = createReleaseEventStore();
  events.recordBlocked({ name: "Nobody", executable: "setup.exe" });
  events.recordBlocked({ name: "Sam", executable: "setup.exe", ownerTag: mediaOwnerTag("sam") });
  const app = Fastify();
  registerModels(app);
  app.decorateRequest("auth", null);
  app.addHook("onRequest", async (request) => {
    request.auth = { user: { id, name: id, isAdmin } } as AuthContext;
  });
  registerActivityRoutes(app, {} as AppConfig, events, {
    get: async () => ({ items: [], services: [], total: 0, checkedAt: "2027-01-01T00:00:00Z" }),
  });
  try {
    const response = await app.inject({ method: "GET", url: "/api/activity" });
    return (response.json() as { blocked: { name: string }[] }).blocked.map((event) => event.name);
  } finally {
    await app.close();
  }
}

describe("blocked download notices", () => {
  it("tell whoever asked, and administrators when nobody is known to have", async () => {
    expect(await noticesFor("sam", false)).toEqual(["Sam"]);
    expect(await noticesFor("kim", false)).toEqual([]);
    expect(await noticesFor("alex", true)).toEqual(["Nobody"]);
  });
});
