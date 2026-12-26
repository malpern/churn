import { titleRank, titleSlips, titleWords } from "../../../../backend/src/title-match";

import { entryTitle, type LibraryEntry } from "@/features/library/library-entries";

/**
 * Frontend-only library search. Titles are matched by default, but the year,
 * network, rating and overview are searchable too so "2021", "hbo" or "spiders"
 * narrow the grid without leaving the page. Titles forgive punctuation, spaces
 * and numerals, and when nothing at all matches, the closest titles are shown
 * in case of a typo.
 */
export function searchLibraryEntries(
  entries: LibraryEntry[],
  query: string,
): LibraryEntry[] {
  const tokens = tokenize(query);
  if (tokens.length === 0) {
    return entries;
  }

  const typed = titleWords(query);
  const scored: { entry: LibraryEntry; rank: number }[] = [];
  for (const entry of entries) {
    const titleTokens = tokenize(entryTitle(entry));
    const titleHit =
      tokens.every((token) => matches(titleTokens, token)) ||
      titleRank(typed, titleWords(entryTitle(entry))) !== null;
    if (!titleHit) {
      const haystack = [...titleTokens, ...tokenize(otherFields(entry))];
      if (!tokens.every((token) => matches(haystack, token))) {
        continue;
      }
    }
    scored.push({ entry, rank: titleHit ? 0 : 1 });
  }

  if (scored.length === 0) {
    return entries
      .map((entry) => ({ entry, slips: titleSlips(typed, titleWords(entryTitle(entry))) }))
      .filter((close): close is { entry: LibraryEntry; slips: number } => close.slips !== null)
      .sort((left, right) => left.slips - right.slips)
      .map((close) => close.entry);
  }

  // Stable sort: title hits come first, the grid's existing activity/library
  // ordering survives inside each group.
  return scored.sort((left, right) => left.rank - right.rank).map((hit) => hit.entry);
}

function otherFields(entry: LibraryEntry): string {
  const year = entry.library?.year ?? entry.requested?.year ?? entry.activity?.year;
  return [
    year === undefined ? "" : String(year),
    entry.library?.officialRating,
    entry.library?.rating ?? entry.requested?.rating ?? entry.activity?.rating,
    entry.requested?.network,
    entry.activity?.network,
    entry.library?.overview,
    entry.requested?.overview,
    entry.activity?.overview,
  ]
    .filter((value) => value !== undefined && value !== "")
    .join(" ");
}

function matches(haystack: string[], token: string): boolean {
  return haystack.some((candidate) => candidate.includes(token));
}

function tokenize(value: string): string[] {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
