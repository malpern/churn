import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { createDirectImporter, type DirectImportFile } from "../src/direct-import.js";
import { UpstreamError } from "../src/errors.js";
import { A, household, MINUTE } from "./import-household.js";

// Every step is written to disk, and each test runs a whole import dozens of times.
vi.setConfig({ testTimeout: 180_000 });

/**
 * Breaks every call an import makes, one at a time, in each of these ways, and then lets it carry on.
 * On 2026-12-31 this found season packs that could never finish, which 1,936 tests had not.
 */
const FAULTS = {
  "crashes before": { crash: true, does: false },
  "crashes after": { crash: true, does: true },
  "errors before": { crash: false, does: false },
  "errors after": { crash: false, does: true },
};
/** What Sonarr makes of the first import. Any later one works. */
const FIRST = { works: [1], "lands only part": [1, 2] };
const never = new Promise<never>(() => {});
const episodesIn = ({ files }: { files: DirectImportFile[] }) => files.flatMap(file => file.episodeIds).filter(id => id !== undefined);

async function run(context: Parameters<typeof household>[0], first: keyof typeof FIRST, fault: keyof typeof FAULTS, at: number) {
  const { config, deps, episodes, getTorrents, land, request, stateDir, time, world } = household(context);
  const wanted = FIRST[first], { crash, does } = FAULTS[fault];
  episodes[A] = wanted;
  await request(A);
  let calls = 0, broke = "", crashed = () => {};
  const again: number[] = [], overlapping: number[] = [];
  const breaking = Object.fromEntries(Object.entries(deps).map(([name, work]) => [name, async (...args: never[]) => {
    const act = work as (...args: never[]) => Promise<unknown>;
    if (++calls !== at) return act(...args);
    broke = name;
    if (does) await act(...args);
    if (!crash) throw new UpstreamError("sonarr", "unreachable", "lost");
    crashed();
    return never;
  }])) as typeof deps;
  let seen = 0, settled = 0;
  // A few more looks once every episode is in, in case one sends something again.
  for (let round = 0; round < 40 && settled < 3; round++) {
    if (wanted.every(id => world.library.has(id))) settled++;
    time.now += MINUTE / 2;
    const crashing = new Promise<void>(resolve => { crashed = resolve; });
    await Promise.race([crashing, createDirectImporter(config,
      { deps: breaking, now: () => time.now, retryMs: MINUTE, timeoutMs: 10 * MINUTE }).poll(await getTorrents())]);
    // A new process finds no scan under way.
    for (const file of readdirSync(stateDir)) if (file.startsWith("import-scan")) rmSync(path.join(stateDir, file));
    for (; seen < world.commands.length; seen++) {
      const ids = episodesIn(world.commands[seen]!);
      again.push(...ids.filter(id => world.library.has(id)));
      if (world.commands.slice(0, seen).some(({ status }) => status === "started")) overlapping.push(seen);
    }
    for (const [index, command] of world.commands.entries()) if (command.status === "started") {
      const ids = episodesIn(command);
      land(A, first === "lands only part" && index === 0 ? ids.slice(1) : ids);
      command.status = "completed";
    }
  }
  return { again, broke, missing: wanted.filter(id => !world.library.has(id)), overlapping, tags: world.queue[0]!.tags! };
}

for (const first of Object.keys(FIRST) as (keyof typeof FIRST)[]) {
  for (const fault of Object.keys(FAULTS) as (keyof typeof FAULTS)[]) {
    it.concurrent(`an import that ${first}, when one call ${fault} it is made`, async context => {
      const broken = new Set<string>();
      for (let at = 1; ; at++) {
        const { broke, ...result } = await run(context, first, fault, at);
        if (!broke) break;
        broken.add(broke);
        const where = `call ${at}, ${broke}`;
        expect({ where, again: result.again, overlapping: result.overlapping }).toEqual({ where, again: [], overlapping: [] });
        // Whether a lost request to start was heard can't be known, so it is never sent again.
        if (broke === "start") expect(result.tags, where).toMatch(/churn-import/);
        else expect({ where, missing: result.missing }).toEqual({ where, missing: [] });
      }
      expect([...broken]).toEqual(expect.arrayContaining(["queue", "preview", "start", "command", "history"]));
    });
  }
}
