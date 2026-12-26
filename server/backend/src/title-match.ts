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
 * punctuation, "II" and "two" as 2, and without "the" and "and" (unless
 * that is all there is).
 */
export function titleWords(text: string): string[] {
  const words = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['’‘`´]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const telling = words.filter((word) => !SMALL_WORDS.has(word));
  return (telling.length > 0 ? telling : words).map(
    (word, index) => NUMBERS[word] ?? (index > 0 ? LATER_NUMBERS[word] : undefined) ?? word,
  );
}

/** How well a query finds a title: 0 is the title itself, 1 its beginning, 2 anywhere in it. */
export function titleRank(query: string[], title: string[]): 0 | 1 | 2 | null {
  if (query.length === 0 || title.length === 0) return null;
  const typed = query.join("");
  const whole = title.join("");
  if (typed === whole) return 0;
  // With or without the spaces: "spiderman" and "Spider-Man", "wall e" and "WALL·E".
  if (whole.startsWith(typed) && (typed.length >= 4 || title[0]!.startsWith(typed))) return 1;
  if (typed.length >= 4 && title.some((_, index) => index > 0 && title.slice(index).join("").startsWith(typed))) return 2;
  // Every word begins one of the title's, in any order.
  const left = [...title];
  for (const word of [...query].sort((a, b) => b.length - a.length)) {
    const found = left.findIndex((candidate) => candidate.startsWith(word));
    if (found < 0) return null;
    left.splice(found, 1);
  }
  return 2;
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
export function titleSlips(query: string[], title: string[]): number | null {
  if (query.length === 0 || title.length === 0) return null;
  const typed = query.join("");
  if (typed.length < 4) return null;
  let total: number | null = 0;
  const left = [...title];
  for (const [index, word] of query.entries()) {
    let best = slips(word.length) + 1;
    let at = -1;
    for (const [position, candidate] of left.entries()) {
      const distance = wordSlips(word, candidate, best - 1, index === query.length - 1);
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
  const joined = wordSlips(typed, title.join(""), slips(typed.length), false);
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
