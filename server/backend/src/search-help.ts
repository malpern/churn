import { titleKey, titleRank, titleSlips, titleWords, type TitleWords } from "./title-match.js";
import { WELL_KNOWN_PEOPLE, WELL_KNOWN_TITLES } from "./well-known-names.js";

/**
 * Help with the typing in a search: finishing a title, and "did you mean" for
 * a misspelt one. It knows the household's own titles and a built-in list of
 * well-known ones, so what people type is sent nowhere new.
 */

interface Known {
  name: string;
  words: TitleWords;
}

const MAX_COMPLETIONS = 5;
const MAX_PEOPLE_COMPLETIONS = 2;

function known(list: string): Known[] {
  return list.split("\n").map((name) => ({ name, words: titleWords(name) }));
}

/** With "Star Wars" ahead of "Star Wars: Episode I", for whoever wants them all. */
function withSeries(titles: Known[]): Known[] {
  const names = new Set(titles.map((title) => title.name));
  return titles.flatMap((title) => {
    const series = title.name.split(": ")[0]!;
    if (series === title.name || names.has(series)) return [title];
    names.add(series);
    return [{ name: series, words: titleWords(series) }, title];
  });
}

let lists: { titles: Known[]; people: Known[] } | undefined;
function wellKnown() {
  lists ??= { titles: withSeries(known(WELL_KNOWN_TITLES)), people: known(WELL_KNOWN_PEOPLE) };
  return lists;
}

export interface SearchHelp {
  /** What was probably meant, when nothing well known fits what was typed. */
  didYouMean?: string;
  /** Titles and names that begin with what was typed, best known first. */
  completions: string[];
  /** The proper name of the title typed: "Rocky II" for "rocky two". */
  properTitle?: string;
}

export function searchHelp(query: string, library: string[]): SearchHelp {
  const typed = titleWords(query);
  const letters = typed.text.join("");
  if (letters.length < 2) return { completions: [] };
  const { titles, people } = wellKnown();

  const starting: string[] = [];
  const within: string[] = [];
  let properTitle: string | undefined;
  let fits = library.some((title) => titleRank(typed, titleWords(title)) !== null);
  for (const title of titles) {
    const rank = titleRank(typed, title.words);
    if (rank === null) continue;
    fits = true;
    if (rank === 0) properTitle ??= title.name;
    if (rank === 1) starting.push(title.name);
    if (rank === 2) within.push(title.name);
    if (starting.length >= MAX_COMPLETIONS) break;
  }
  const names: string[] = [];
  if (letters.length >= 4) {
    for (const person of people) {
      if (!isNamed(typed, person.words)) continue;
      fits = true;
      if (titleKey(typed) !== titleKey(person.words)) names.push(person.name);
      if (names.length >= MAX_PEOPLE_COMPLETIONS) break;
    }
  }
  // The same title twice (a remake, a show and its film) is one to choose.
  const seen = new Set([titleKey(typed)]);
  const completions = [...starting.slice(0, MAX_COMPLETIONS - names.length), ...names, ...within]
    .filter((name) => {
      const key = titleKey(titleWords(name));
      return !seen.has(key) && seen.add(key);
    })
    .slice(0, MAX_COMPLETIONS);
  if (fits) return { completions, ...(properTitle ? { properTitle } : {}) };

  // Their own titles win a tie, then the best known.
  const best = closest(typed, [...library.map((name) => ({ name, words: titleWords(name) })), ...titles]);
  const person = closest(typed, people);
  const meant = best && (!person || best.slips <= person.slips) ? best : person;
  return { completions, ...(meant ? { didYouMean: meant.name } : {}) };
}

/** The name, or its last part, begins with what was typed. */
function isNamed({ text: typed }: TitleWords, { text: name }: TitleWords): boolean {
  if (name.join("").startsWith(typed.join(""))) return true;
  return typed.length === 1 && name.length > 1 && name[name.length - 1]!.startsWith(typed[0]!);
}

function closest(typed: TitleWords, names: Known[]): { name: string; slips: number } | undefined {
  let best: { name: string; slips: number; spare: number } | undefined;
  for (const { name, words } of names) {
    const slips = titleSlips(typed, words);
    if (slips === null) continue;
    // One word more or less than typed matters less than a slip, but more than fame.
    const spare = Math.min(1, Math.abs(words.text.length - typed.text.length));
    if (!best || slips < best.slips || (slips === best.slips && spare < best.spare)) best = { name, slips, spare };
  }
  return best;
}
