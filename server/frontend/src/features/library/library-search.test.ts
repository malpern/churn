import { describe, expect, it } from "vitest";

import type { LibraryEntry } from "@/features/library/library-entries";
import { searchLibraryEntries } from "@/features/library/library-search";

const entries = ["Spider-Man 2", "WALL·E", "Rocky II", "Paddington 2", "Heat"].map(
  (name, index) => ({ key: name, library: { id: String(index), name, type: "Movie", overview: "A film about a bear." } }) as unknown as LibraryEntry,
);
const found = (query: string) => searchLibraryEntries(entries, query).map((entry) => entry.library?.name);

describe("searching the library", () => {
  it.each([["spiderman", "Spider-Man 2"], ["wall e", "WALL·E"], ["rocky 2", "Rocky II"], ["padington", "Paddington 2"]])(
    "%s finds %s",
    (query, title) => {
      expect(found(query)).toEqual([title]);
    },
  );

  it("still searches descriptions, and finds nothing for something else", () => {
    expect(found("bear")).toHaveLength(5);
    expect(found("zanzibar")).toEqual([]);
  });
});
