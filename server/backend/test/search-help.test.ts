import { describe, expect, it } from "vitest";

import { isPersonsName, mergePeople, tmdbPersonId } from "../src/people-search.js";
import { searchHelp } from "../src/search-help.js";
import { titleRank, titleSlips, titleWords } from "../src/title-match.js";

const rank = (query: string, title: string) => titleRank(titleWords(query), titleWords(title));
const slips = (query: string, title: string) => titleSlips(titleWords(query), titleWords(title));

// The apps' TitleMatchTests.swift has the same examples; keep them the same.
describe("matching a title", () => {
  it.each([
    ["spiderman", "Spider-Man: Homecoming"],
    ["spider man", "Spider-Man"],
    ["walle", "WALL·E"],
    ["wall-e", "WALL·E"],
    ["schindlers list", "Schindler’s List"],
    ["rocky 2", "Rocky II"],
    ["rocky two", "Rocky II"],
    ["rocky ii", "Rocky II"],
    ["rocky 5", "Rocky V"],
    ["oceans 11", "Ocean's Eleven"],
    ["godfather", "The Godfather"],
    ["the lord of rings", "The Lord of the Rings"],
    ["fast & furious", "Fast and Furious"],
    ["lord of teh rings", "The Lord of the Rings"],
    ["samurai seven", "Seven Samurai"],
    ["amelie", "Amélie"],
    ["seven", "Se7en"],
    ["the", "The The"],
    ["M", "M"],
    ["ali", "Alien"],
    ["七人", "七人の侍"],
    // Half typed, a number is still a word.
    ["thr", "Three Billboards Outside Ebbing, Missouri"],
    ["te", "Ten Things I Hate About You"],
    ["ten", "Tenet"],
    ["sev", "Seven"],
    ["on", "One Flew Over the Cuckoo's Nest"],
    ["ocean's ele", "Ocean's Eleven"],
    ["rocky i", "Rocky II"],
    ["twelve monk", "12 Monkeys"],
    ["3 bill", "Three Billboards"],
  ])("%s finds %s", (query, title) => {
    expect(rank(query, title)).not.toBeNull();
  });

  it.each([
    ["heat", "The Atom"],
    ["paddington 3", "Paddington 2"],
    ["", "Heat"],
    ["the god", "Go, Dog. Go!"],
    ["one", "1917"],
    ["rocky 2", "Rocky III"],
  ])("%s does not find %s", (query, title) => {
    expect(rank(query, title)).toBeNull();
  });

  it("puts the title itself first, then those that begin with it", () => {
    expect([rank("it", "It"), rank("it", "It Follows"), rank("follows", "It Follows")]).toEqual([0, 1, 2]);
  });

  it.each([
    ["padington", "Paddington 2", 1],
    ["incepton", "Inception", 1],
    ["shawshenk", "The Shawshank Redemption", 1],
    ["brakeing bad", "Breaking Bad", 2],
    ["dunkrik", "Dunkirk", 1],
    ["brave hart", "Braveheart", 1],
  ])("%s is close to %s", (query, title, expected) => {
    expect(slips(query, title)).toBe(expected);
  });

  it.each([
    ["dun", "Dan"],
    ["heat", "Meat"],
    ["incepton", "Interception Point"],
    ["my home movies", "Home Alone"],
  ])("%s is not close to %s", (query, title) => {
    expect(slips(query, title)).toBeNull();
  });
});

describe("did you mean", () => {
  it.each([
    ["incepton", "Inception"],
    ["interstelar", "Interstellar"],
    ["godfathr", "The Godfather"],
    ["shawshenk", "The Shawshank Redemption"],
    ["forest gump", "Forrest Gump"],
    ["star wasr", "Star Wars"],
    ["brakeing bad", "Breaking Bad"],
    ["miyasaki", "Hayao Miyazaki"],
    ["tom hnaks", "Tom Hanks"],
  ])("%s means %s", (query, meant) => {
    expect(searchHelp(query, []).didYouMean).toBe(meant);
  });

  it.each(["inception", "incep", "se7en", "pi", "kurosawa", "hanks", "asdfghjk", "m", "!!"])(
    "says nothing about %s",
    (query) => {
      expect(searchHelp(query, []).didYouMean).toBeUndefined();
    },
  );

  it("says nothing when it is a title of theirs nobody has heard of", () => {
    expect(searchHelp("incepton", ["Incepton Holiday 1998"]).didYouMean).toBeUndefined();
  });

  it("knows their own titles", () => {
    expect(searchHelp("zanzibarr holidy", ["Zanzibar Holiday"]).didYouMean).toBe("Zanzibar Holiday");
  });

  it.each([["rocky two", "Rocky II"], ["pulp fiction", "Pulp Fiction"], ["lord of teh rings", "The Lord of the Rings"]])(
    "knows the proper name of %s",
    (query, title) => {
      expect(searchHelp(query, []).properTitle).toBe(title);
    },
  );

  it("finishes a title that begins with a number, from its first letters", () => {
    expect(searchHelp("three bill", []).completions[0]).toContain("Three Billboards");
    expect(searchHelp("tene", []).completions).toContain("Tenet");
    expect(searchHelp("tenett", []).didYouMean).toBe("Tenet");
  });

  it("finishes titles and names, best known first and once each", () => {
    expect(searchHelp("interst", []).completions[0]).toBe("Interstellar");
    expect(searchHelp("miyaz", []).completions[0]).toBe("Hayao Miyazaki");
    const { completions } = searchHelp("star w", []);
    expect(completions[0]).toBe("Star Wars");
    expect(completions.length).toBeLessThanOrEqual(5);
    expect(new Set(completions).size).toBe(completions.length);
  });
});

describe("people in a search", () => {
  const jellyfin = [
    { Id: "j1", Name: "Kiyoshi Kurosawa", ProviderIds: { Tmdb: "2" }, ImageTags: { Primary: "t" } },
    { Id: "j2", Name: "Akira Kurosawa" },
    { Id: "j3", Name: "Kurosawan Fan" },
  ];

  it("uses the household's page for someone when there is one, in TMDB's order", () => {
    const people = mergePeople("kurosawa", jellyfin, [
      { id: 1, name: "Akira Kurosawa", profile_path: "/a.jpg" },
      { id: 2, name: "Kiyoshi Kurosawa" },
      { id: 3, name: "Kazuko Kurosawa" },
    ]);
    expect(people.map((person) => person.id)).toEqual(["j2", "j1", "tmdb-3"]);
    expect(people[0]!.imageUrl).toContain("a.jpg");
    expect(people[1]!.imageUrl).toBe("/api/library/images/j1?tag=t");
  });

  it("works without TMDB, and wants a whole name", () => {
    expect(mergePeople("kurosawa", jellyfin, []).map((person) => person.id)).toEqual(["j1", "j2"]);
    expect(mergePeople("kuro", jellyfin, [])).toEqual([]);
    expect(mergePeople("akira kuro", jellyfin, []).map((person) => person.id)).toEqual(["j2"]);
  });

  it("knows a surname or a full name from a first name", () => {
    expect(isPersonsName("Kurosawa", "Akira Kurosawa")).toBe(true);
    expect(isPersonsName("akira kurosawa", "Akira Kurosawa")).toBe(true);
    expect(isPersonsName("akira", "Akira Kurosawa")).toBe(false);
  });

  it("tells its own keys from Jellyfin's", () => {
    expect(tmdbPersonId("tmdb-488")).toBe(488);
    for (const id of ["488", "tmdb-", "tmdb-0", "tmdb-1/2", "f27caa37e5142225cceded48f6553502"]) {
      expect(tmdbPersonId(id)).toBeUndefined();
    }
  });
});
