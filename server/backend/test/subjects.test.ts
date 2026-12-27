import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Check } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { guideGroups } from "../src/guide-topics.js";
import { isAllowedArtworkUrl } from "../src/search.js";
import { createSubjects, SubjectsFile, type Subject } from "../src/subjects.js";

const shipped = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../subjects.json"), "utf8")) as Record<string, Subject>;
const ids = guideGroups().flatMap(({ topics }) => topics.map(({ id }) => id));

describe("the subjects in this repository", () => {
  it("all have films, and there are no others", () => {
    expect(Check(SubjectsFile, shipped)).toBe(true);
    expect(Object.keys(shipped).sort()).toEqual([...ids].sort());
  });

  it("each fill a page, lead on to others, and name every film once", () => {
    for (const [id, { picture, related, rows }] of Object.entries(shipped)) {
      const films = rows.flatMap((row) => row.films.map((film) => film.id));
      expect([id, films.length >= 12, new Set(films).size === films.length]).toEqual([id, true, true]);
      expect([id, related.length, related.every((other) => other !== id && ids.includes(other))]).toEqual([id, 4, true]);
      expect([id, isAllowedArtworkUrl(picture)]).toEqual([id, true]);
    }
  });

  it("look different from each other where they are browsed together", () => {
    for (const { title, topics } of guideGroups()) {
      expect([title, new Set(topics.map(({ id }) => shipped[id]!.picture)).size]).toEqual([title, topics.length]);
    }
  });
});

it("does without subjects it can't read, and says so", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-subjects-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const onWarning = vi.fn();
  expect(await createSubjects({ file: path.join(dir, "none.json"), onWarning })()).toEqual(new Map());
  expect(onWarning).not.toHaveBeenCalled();
  const file = path.join(dir, "broken.json");
  writeFileSync(file, "{");
  expect(await createSubjects({ file, onWarning })()).toEqual(new Map());
  expect(onWarning).toHaveBeenCalledOnce();
});
