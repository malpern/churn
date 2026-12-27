import { ApiError } from "./errors.js";

/** The TMDB id in an address. */
export function parseTmdbId(value: string): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ApiError(400, "invalid_tmdb_id", "tmdbId must be a positive integer");
  }
  return id;
}
