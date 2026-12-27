import { readFile } from "node:fs/promises";

import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

import { guideTopic } from "./guide-topics.js";
import type { StoryFile } from "./schemas/stories.js";
import { storyImage, storyMovies } from "./stories.js";

/** What there is to see about a subject before anybody writes a guide to it. */
const Subject = Type.Object({
  line: Type.String({ minLength: 1, maxLength: 120 }),
  /** A still, on TMDB. */
  picture: Type.String({ maxLength: 2000 }),
  /** Ids in `guide-topics.ts`. */
  related: Type.Array(Type.String(), { minItems: 1 }),
  rows: Type.Array(Type.Object({
    title: Type.String({ minLength: 1 }),
    /** By TMDB id. The title is only for whoever reads the file. */
    films: Type.Array(Type.Object({ title: Type.String(), id: Type.Integer({ minimum: 1 }) }), { minItems: 1 }),
  }), { minItems: 1 }),
});
export type Subject = Static<typeof Subject>;
export const SubjectsFile = Type.Record(Type.String(), Subject);

export type Subjects = ReadonlyMap<string, Subject>;

/**
 * Films chosen by hand for every subject, by its id. They are part of churn, in
 * `server/subjects.json`, and change only with a release, so are read once.
 */
export function createSubjects(options: { file?: string; onWarning?: (message: string) => void }): () => Promise<Subjects> {
  let read: Promise<Subjects> | undefined;
  return () => (read ??= load());

  async function load(): Promise<Subjects> {
    if (!options.file) return new Map();
    try {
      const subjects: unknown = JSON.parse(await readFile(options.file, "utf8"));
      if (Check(SubjectsFile, subjects)) return new Map(Object.entries(subjects));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    }
    options.onWarning?.("Could not read the subjects' films");
    return new Map();
  }
}

/** Its picture for a card. There can be seventy on a page, so not the largest. */
export function subjectImage(subject: Subject | undefined): string | undefined {
  return storyImage(subject?.picture.replace("/t/p/original/", "/t/p/w780/"));
}

/**
 * A subject's films as a page of their own or, after a guide, those the guide
 * didn't show. Nothing when it showed them all.
 */
export function filmsPage(id: string, subject: Subject, guide?: StoryFile): StoryFile | undefined {
  const title = guideTopic(id)!.name;
  if (!guide) {
    return {
      title,
      subtitle: subject.line,
      hero: { url: subject.picture },
      blocks: subject.rows.flatMap((row) => [
        { type: "heading" as const, text: row.title },
        { type: "titles" as const, movies: row.films.map((film) => film.id) },
      ]),
    };
  }
  const shown = new Set(storyMovies(guide).shown);
  const rest = subject.rows.flatMap((row) => row.films.map((film) => film.id)).filter((film) => !shown.has(film));
  return rest.length === 0 ? undefined : {
    title,
    blocks: [{ type: "heading", text: "More to Watch" }, { type: "titles", movies: rest }],
  };
}
