import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

import { observeDownloads } from "../src/direct-grab.js";
import { UpstreamError } from "../src/errors.js";
import { A, B, household, user } from "./import-household.js";

it.concurrent("imports another release after the first one landed and was removed unseen", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  home.world.queue = [];
  home.world.library.clear();
  await home.request(B);
  await home.poll();
  expect(home.sent()).toEqual([A, B]);
});

it.concurrent("the history alone also shows that an earlier import is over", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.land(A, [1]);
  // Sonarr forgot the command and gave its number to something else.
  home.world.commands[0]!.queued = "2020-01-01T00:00:00Z";
  home.world.queue = [];
  home.world.library.clear();
  await home.request(B);
  await home.poll();
  expect(home.sent()).toEqual([A, B]);
});

it.concurrent("imports a missing episode by itself after a pack landed in part", async context => {
  const home = household(context);
  home.episodes[A] = [1, 2];
  home.episodes[B] = [2];
  await home.request(A);
  await home.poll();
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  await home.poll(2);
  await home.request(B);
  await home.poll();
  // The pack tries the rest first. The other release waits until that is over.
  expect(home.sent()).toEqual([A, A]);
  home.world.commands[1]!.status = "completed";
  await home.poll();
  expect(home.sent()).toEqual([A, A, B]);
});

for (const outage of [false, true]) it.concurrent("sends only the episodes that a pack left out, history down at first: " + outage, async context => {
  const home = household(context);
  home.episodes[A] = [1, 2, 3];
  const row = await home.request(A);
  await home.poll();
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  home.world.offline = outage;
  await home.poll();
  home.world.offline = false;
  await home.poll(outage ? 6 : 3);
  const asked = () => home.world.commands.map(({ files }) => files.flatMap(file => file.episodeIds));
  expect(asked()).toEqual([[1, 2, 3], [2, 3]]);
  // Another part, and then the last.
  for (const id of [2, 3]) {
    home.land(A, [id]);
    home.world.commands.at(-1)!.status = "completed";
    await home.poll(4);
  }
  expect(asked()).toEqual([[1, 2, 3], [2, 3], [3]]);
  expect(row.tags).not.toContain("churn-import-failed");
  expect(home.held()).toBe(0);
});

it.concurrent("sends the rest of a pack that took longer than the time limit", async context => {
  const home = household(context);
  home.episodes[A] = [1, 2];
  const row = await home.request(A);
  await home.poll();
  home.land(A, [1]);
  await home.poll(60);
  expect(home.sent()).toEqual([A]);
  home.world.commands[0]!.status = "completed";
  await home.poll(20);
  expect(home.sent()).toEqual([A, A]);
  home.land(A, [2]);
  home.world.commands[1]!.status = "completed";
  await home.poll(20);
  expect(row.tags).not.toContain("churn-import-failed");
  expect(home.held()).toBe(0);
});

it.concurrent("stops after three attempts that bring in nothing more", async context => {
  const home = household(context);
  home.episodes[A] = [1, 2];
  const row = await home.request(A);
  await home.poll();
  home.land(A, [1]);
  for (let round = 0; round < 40; round++) {
    for (const command of home.world.commands) command.status = "completed";
    await home.poll();
  }
  expect(home.sent()).toEqual([A, A, A, A]);
  expect(row.tags).toContain("churn-import-failed");
});

it.concurrent("does not send the rest of a pack while its import may still run", async context => {
  const home = household(context);
  home.episodes[A] = [1, 2];
  await home.request(A);
  await home.poll();
  home.land(A, [1]);
  await home.poll(60);
  expect(home.sent()).toEqual([A]);
});

it.concurrent("another release goes on when the earlier one lands while its import is checked", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.world.queue = [];
  await home.request(B);
  home.world.checking = () => {
    home.world.checking = () => {};
    home.land(A, [1]);
    home.world.commands[0]!.status = "completed";
  };
  await home.poll(3);
  expect(home.sent()).toEqual([A, B]);
});

it.concurrent("tries a failed import again after the history was down for a moment", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.world.commands[0]!.status = "failed";
  home.world.offline = true;
  await home.poll();
  home.world.offline = false;
  await home.poll(4);
  expect(home.sent()).toEqual([A, A]);
});

it.concurrent("an unreadable record uses up no attempts", async context => {
  const home = household(context);
  const row = await home.request(A);
  const file = path.join(home.stateDir, "import-journal", "9".repeat(64));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "{");
  await home.poll(20);
  expect(home.sent()).toEqual([]);
  expect(row.tags).not.toContain("churn-import-failed");
  rmSync(file);
  await home.poll();
  expect(home.sent()).toEqual([A]);
});

it.concurrent("refuses a copy whose folder was recorded for another kind before adding it", async context => {
  const home = household(context);
  await home.request(A);
  home.world.queue = [];
  await expect(home.request(A, {}, "movie")).rejects.toMatchObject({ code: "conflicting_transfer" });
  expect(home.world.queue).toEqual([]);
});

it.concurrent("waits for an earlier import for as long as it runs", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.world.queue = [];
  const row = await home.request(B);
  await home.poll(100);
  expect(home.sent()).toEqual([A]);
  expect(row.tags).not.toContain("churn-import-failed");
  home.world.commands[0]!.status = "failed";
  await home.poll();
  expect(home.sent()).toEqual([A, B]);
});

for (const answered of [true, false]) it.concurrent("sends the next release once Sonarr has no import left, answered: " + answered, async context => {
  const home = household(context);
  await home.request(A);
  if (!answered) home.world.starting = () => { throw new UpstreamError("sonarr", "unreachable", "no answer"); };
  await home.poll(25);
  home.world.starting = () => {};
  if (!answered) home.world.queue = [];
  const row = await home.request(B);
  const running = answered ? home.world.commands[0]! : home.world.lost;
  running.status = "started";
  await home.poll(50);
  // An import may still be running, long after the time limit.
  expect(home.sent()).toEqual(answered ? [A] : []);
  expect(row.tags).not.toContain("churn-import-failed");
  running.status = "failed";
  await home.poll(3);
  expect(home.sent()).toEqual(answered ? [A, B] : [B]);
});

it.concurrent("says that usage is unclear when an imported download runs again", async context => {
  const home = household(context);
  const row = await home.request(A);
  await home.poll();
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  await home.poll(2);
  expect(home.held()).toBe(0);
  row.progress = 0.5;
  const doubled = new Set<string>();
  observeDownloads(home.stateDir, [row], () => true, Date.now(), Date.now(), undefined, doubled);
  expect(doubled).toEqual(new Set([user.id]));
});

it.concurrent("imports a show again that was deleted and has a new number", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  await home.poll(2);
  Object.assign(home.world, { queue: [], library: new Map(), history: [], series: 4 });
  await home.request(A);
  await home.poll(3);
  expect(home.sent()).toEqual([A, A]);
});

it.concurrent("tries again after a connection that Sonarr refused", async context => {
  const home = household(context);
  await home.request(A);
  home.world.starting = () => { throw new UpstreamError("sonarr", "unreachable", "refused", undefined, true); };
  await home.poll();
  home.world.starting = () => {};
  await home.poll(3);
  expect(home.sent()).toEqual([A]);
});

it.concurrent("counts a download once when it is requested again during its import", async context => {
  const home = household(context);
  await home.request(A);
  await home.poll();
  expect(home.held()).toBe(80);
  const [first] = home.world.queue;
  home.world.queue = [];
  const row = await home.request(A);
  expect(row.tags).not.toBe(first!.tags);
  home.land(A, [1]);
  home.world.commands[0]!.status = "completed";
  await home.poll(3);
  expect(home.sent()).toEqual([A]);
  expect(home.held()).toBe(0);
});

it.concurrent("imports a download that kept its unfinished files in another folder", async context => {
  const home = household(context);
  await home.request(A, { content_path: "/data/incomplete/a" });
  await home.poll();
  expect(home.sent()).toEqual([A]);
});
