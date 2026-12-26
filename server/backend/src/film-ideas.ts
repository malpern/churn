import path from "node:path";

import { createKeptAnswers, type AskProblem, type ClaudeDesk } from "./kept-answers.js";
import { suggestFilms, SUGGEST_WORST_MICROS, type FilmIdea } from "./upstream/claude.js";

/** A suggestion matched to a real film. */
export interface FoundIdea {
  tmdbId: number;
  reason: string;
}

/** Finds the film an idea means; null when there is no such film, or it doesn't belong here. */
export type FindFilm = (idea: { title: string; year: number }) => Promise<number | null>;

/** Suggestions Claude makes for a film when someone asks. */
export interface FilmIdeas {
  /** What was already answered for a film, without asking Claude. */
  kept(tmdbId: number): FoundIdea[] | undefined;
  ask(
    film: { tmdbId: number; title: string; year?: number },
    find: FindFilm,
  ): Promise<{ state: "ok" | AskProblem; ideas: FoundIdea[] }>;
}

export function createFilmIdeas(options: {
  stateDir: string;
  desk: ClaudeDesk;
  onWarning?: (message: string) => void;
}): FilmIdeas {
  const answers = createKeptAnswers<FilmIdea[], FoundIdea[], "unavailable">({
    ...options,
    filePath: path.join(options.stateDir, "film-ideas.json"),
    worstMicros: SUGGEST_WORST_MICROS,
  });
  return {
    kept: (tmdbId) => answers.kept(tmdbId),
    async ask(film, find) {
      const answer = await answers.ask(film.tmdbId, {
        call: async (apiKey) => {
          const { ideas, micros } = await suggestFilms(apiKey, film);
          return { value: ideas, micros };
        },
        finish: async (suggested) => {
          const { found, missed } = await findAll(film.tmdbId, suggested, find);
          // When some couldn't be looked up, show the rest now and look for them all again next time.
          return found.length ? { state: "ok", value: found, keep: !missed } : { state: "unavailable" };
        },
      });
      return answer.state === "ok" ? { state: "ok", ideas: answer.value } : { state: answer.state, ideas: [] };
    },
  };
}

/** The real films among those Claude named, once each. One that can't be found is left out, which catches any it made up. */
export async function findAll(
  film: number,
  named: FilmIdea[],
  find: FindFilm,
): Promise<{ found: FoundIdea[]; missed: boolean }> {
  let missed = false;
  const found = await Promise.all(named.map(async (idea) => {
    const tmdbId = await find(idea).catch(() => {
      missed = true;
      return null;
    });
    return tmdbId === null || tmdbId === film ? [] : [{ tmdbId, reason: idea.reason }];
  }));
  return { found: [...new Map(found.flat().map((idea) => [idea.tmdbId, idea])).values()], missed };
}
