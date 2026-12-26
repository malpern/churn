/**
 * How a typed title is compared with a real one. The apps do the same in
 * ChurnKit's TitleMatch.swift: change both, and the shared examples in their
 * tests.
 */

const NUMBERS: Record<string, string> = {
  one: "1", two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  ten: "10", eleven: "11", twelve: "12",
  se7en: "7",
  ii: "2", iii: "3", iv: "4", vi: "6", vii: "7", viii: "8", ix: "9",
};
/** Numerals only after another word: "Rocky V", but "V for Vendetta". */
const LATER_NUMBERS: Record<string, string> = { v: "5", x: "10" };
/** "Teh" is how people type "the". */
const SMALL_WORDS = new Set(["the", "teh", "a", "an", "and"]);

/**
 * A title as words to compare: no accents, capitals, apostrophes or
 * punctuation, and without "the" and "and" (unless that is all there is).
 */
export interface TitleWords {
  /** As written, so half a word still begins it: "thr" and "Three". */
  text: string[];
  /** With "II" and "two" as 2, to tell when two words are the same. */
  same: string[];
}

export function titleWords(title: string): TitleWords {
  const words = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const telling = words.filter((word) => !SMALL_WORDS.has(word));
  const text = telling.length > 0 ? telling : words;
  return {
    text,
    same: text.map((word, index) => NUMBERS[word] ?? (index > 0 ? LATER_NUMBERS[word] : undefined) ?? word),
  };
}

/** One key for every way to write a title. */
export function titleKey(words: TitleWords): string {
  return words.same.join("");
}

/** How well a query finds a title: 0 is the title itself, 1 its beginning, 2 anywhere in it. */
export function titleRank(query: TitleWords, title: TitleWords): 0 | 1 | 2 | null {
  if (query.text.length === 0 || title.text.length === 0) return null;
  if (titleKey(query) === titleKey(title)) return 0;
  // With or without the spaces: "spiderman" and "Spider-Man", "wall e" and "WALL·E".
  const beginsAt = (start: number) =>
    joinedBegins(query.text, title.text.slice(start)) || joinedBegins(query.same, title.same.slice(start));
  const begins = (typed: number, at: number) =>
    title.text[at]!.startsWith(query.text[typed]!) || title.same[at] === query.same[typed];
  if (beginsAt(0) || (query.text.length === 1 && begins(0, 0))) return 1;
  if (title.text.some((_, index) => index > 0 && beginsAt(index))) return 2;
  // Every word begins one of the title's, in any order.
  const left = title.text.map((_, index) => index);
  const longestFirst = query.text.map((_, index) => index).sort((a, b) => query.text[b]!.length - query.text[a]!.length);
  for (const typed of longestFirst) {
    const found = left.findIndex((at) => begins(typed, at));
    if (found < 0) return null;
    left.splice(found, 1);
  }
  return 2;
}

/** Short ones have to keep to one word: "the god" isn't "Go, Dog. Go!". */
function joinedBegins(query: string[], title: string[]): boolean {
  const typed = query.join("");
  return typed.length >= 4 && title.join("").startsWith(typed);
}

/** The slips a word of this length may have. Short words are too alike for any. */
function slips(length: number): number {
  return length < 4 ? 0 : length < 8 ? 1 : 2;
}

/**
 * How many slips away a title is from what was typed, or null when it is
 * something else. A missing, extra, wrong or swapped letter is one slip. The
 * last word may be unfinished. The first letter has to be right.
 */
export function titleSlips(query: TitleWords, title: TitleWords): number | null {
  if (query.text.length === 0 || title.text.length === 0) return null;
  const typed = query.text.join("");
  if (typed.length < 4) return null;
  let total: number | null = 0;
  const left = title.text.map((_, index) => index);
  for (const [index, word] of query.text.entries()) {
    let best = slips(word.length) + 1;
    let at = -1;
    for (const [position, candidate] of left.entries()) {
      const distance =
        query.same[index] === title.same[candidate]
          ? 0
          : wordSlips(word, title.text[candidate]!, best - 1, index === query.text.length - 1);
      if (distance !== null && distance < best) {
        best = distance;
        at = position;
      }
    }
    if (at < 0) {
      total = null;
      break;
    }
    left.splice(at, 1);
    total += best;
  }
  // The spaces were wrong as well: "brave hart".
  const joined = wordSlips(typed, title.text.join(""), slips(typed.length), false);
  if (total === null) return joined;
  return joined === null ? total : Math.min(total, joined);
}

function wordSlips(typed: string, word: string, limit: number, unfinished: boolean): number | null {
  if (typed === word) return 0;
  if (limit < 1 || typed[0] !== word[0] || typed.length > word.length + limit) return null;
  if (!unfinished && word.length > typed.length + limit) return null;
  // Letters by letters, keeping the last two rows; two for swapped neighbours.
  const target = word.slice(0, typed.length + limit);
  let before: number[] = [];
  let previous = Array.from({ length: target.length + 1 }, (_, index) => index);
  for (let row = 1; row <= typed.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= target.length; column += 1) {
      const same = typed[row - 1] === target[column - 1] ? 0 : 1;
      let value = Math.min(previous[column]! + 1, current[column - 1]! + 1, previous[column - 1]! + same);
      if (row > 1 && column > 1 && typed[row - 1] === target[column - 2] && typed[row - 2] === target[column - 1]) {
        value = Math.min(value, before[column - 2]! + 1);
      }
      current.push(value);
    }
    if (Math.min(...current) > limit) return null;
    before = previous;
    previous = current;
  }
  const distance = unfinished ? Math.min(...previous) : target.length === word.length ? previous[target.length]! : limit + 1;
  return distance <= limit ? distance : null;
}
