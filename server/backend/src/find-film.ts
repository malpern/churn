import type { AppConfig } from "./config.js";
import { createArrClient } from "./upstream/servarr.js";

/** The film somebody means by a title: the same one, within a year, as release dates differ by country. */
export async function findFilm(config: AppConfig, idea: { title: string; year: number }): Promise<number | null> {
  const client = createArrClient("radarr", config.services.radarr, Math.max(config.requestTimeoutMs, config.searchTimeoutMs));
  const results = await client.lookupMovie(`${idea.title} ${idea.year}`);
  const wanted = simplify(idea.title);
  const match = results
    .filter((movie) => movie.tmdbId && Math.abs((movie.year ?? 0) - idea.year) <= 1 &&
      movie.title !== undefined && simplify(movie.title) === wanted)
    .sort((a, b) => Math.abs(a.year! - idea.year) - Math.abs(b.year! - idea.year))[0];
  return match?.tmdbId ?? null;
}

function simplify(title: string): string {
  return title.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/&/g, "and")
    .replace(/^(the|a|an)\s+/, "").replace(/[^\p{L}\p{N}]/gu, "");
}
