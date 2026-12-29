import { expect, it } from "vitest";
import type { AppConfig } from "../src/config.js";
import { grabTorrentDirect } from "../src/direct-grab.js";

function scenario(confirmAt: number, pending = 1) {
  let polls = 0;
  let adds = 0;
  let tags = "";
  const config = { requestTimeoutMs: 500, qbittorrent: { url: "http://test", apiKey: "fixture" } } as AppConfig;
  const client = {
    getDefaultSavePath: async () => "/data",
    ensureCategory: async () => {},
    getTorrents: async () => {
      if (adds && ++polls >= confirmAt) return [{ tags, hash: "b".repeat(40), name: "Renamed by provider" }];
      return [{ tags: "churn-direct,churn-series-1", name: "South.Park.S28E01", hash: "a".repeat(40) }];
    },
    addTorrent: async (input: { tags?: string[] }) => {
      adds++;
      tags = (input.tags ?? []).join(",");
      return { added: 1 - pending, pending, failed: 0, torrentIds: [] };
    },
    addTags: async () => {},
  };
  const run = () => grabTorrentDirect(config,
    { title: "South.Park.S28E01", downloadUrl: "https://prowlarr.test/1/download?link=example" },
    { kind: "series", arrId: 1, title: "South Park" },
    { client, pause: async () => {} });
  return { run, counts: () => ({ polls, adds }) };
}

it.each([0, 1])("does not report a rejected remote link as grabbed (pending %i)", async pending => {
  const test = scenario(Infinity, pending);
  await expect(test.run()).rejects.toMatchObject({ code: "download_unconfirmed", statusCode: 502 });
  expect(test.counts()).toEqual({ polls: 5, adds: 1 });
});

it("waits for this exact request and never sends a second one", async () => {
  const test = scenario(3);
  await expect(test.run()).resolves.toMatchObject({ alreadyDownloading: false });
  expect(test.counts()).toEqual({ polls: 3, adds: 1 });
});
