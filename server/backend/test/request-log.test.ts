import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { expect, it } from "vitest";

import { loadConfig } from "../src/config.js";
import { buildServer } from "./support/build-server.js";

it("keeps the offline download token out of the log", async ({ onTestFinished }) => {
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-request-log-"));
  const lines: string[] = [];
  const app = await buildServer(
    loadConfig({ serverDir, env: {}, readDotEnv: false, detectLan: () => undefined }),
    { logger: { write: (line) => void lines.push(line) } },
  );
  onTestFinished(async () => {
    await app.close();
    rmSync(serverDir, { recursive: true, force: true });
  });

  await app.inject("/api/v1/playback/items/item-1/hls.m3u8?quality=max&dl=secret-token&client=tvos");

  const requests = lines
    .map((line) => JSON.parse(line) as { req?: { method: string; url: string } })
    .flatMap((entry) => (entry.req ? [entry.req] : []));
  expect(requests).toMatchObject([
    {
      method: "GET",
      url: "/api/playback/items/item-1/hls.m3u8?quality=max&dl=[hidden]&client=tvos",
    },
  ]);
  expect(lines.join("")).not.toContain("secret-token");
});
