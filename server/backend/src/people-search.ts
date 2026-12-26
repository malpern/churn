import type { SearchPerson } from "./schemas/search.js";
import { titleWords } from "./title-match.js";
import { providerString, type JellyfinItem } from "./upstream/jellyfin.js";
import { TMDB_IMAGE_URL, type TmdbPerson } from "./upstream/tmdb.js";

/** A person page's key: Jellyfin's id for them, or this for someone only TMDB knows. */
const TMDB_PERSON = /^tmdb-([1-9]\d{0,11})$/;
const MAX_PEOPLE = 12;

export function tmdbPersonId(personId: string): number | undefined {
  const id = TMDB_PERSON.exec(personId)?.[1];
  return id === undefined ? undefined : Number(id);
}

export function tmdbPhoto(path: string | null | undefined): string | undefined {
  return path ? `/api/search/images/radarr?url=${encodeURIComponent(`${TMDB_IMAGE_URL}/w500${path}`)}` : undefined;
}

/**
 * Whether what was typed is this person's name: every word is there, and all
 * but the last typed one in full. One word alone has to be a whole name, so a
 * search for "heat" isn't full of Heathers.
 */
export function namesPerson(typed: string[], name: string[]): boolean {
  if (typed.join("").length < 3) return false;
  const left = [...name];
  return typed.every((word, index) => {
    const unfinished = typed.length > 1 && index === typed.length - 1;
    const at = left.findIndex((part) => (unfinished ? part.startsWith(word) : part === word));
    if (at < 0) return false;
    left.splice(at, 1);
    return true;
  });
}

/** Their whole name, or their surname: who somebody typing this wants. */
export function isPersonsName(query: string, name: string): boolean {
  const typed = titleWords(query).text;
  const words = titleWords(name).text;
  return typed.join("") === words.join("") || (typed.length === 1 && words[words.length - 1] === typed[0]);
}

/**
 * People of that name, once each. TMDB knows who is best known; Jellyfin's
 * page for someone is the better one, so it is used when there is one.
 */
export function mergePeople(query: string, jellyfin: JellyfinItem[], tmdb: TmdbPerson[]): SearchPerson[] {
  const typed = titleWords(query).text;
  const owned = jellyfin.filter((person) => person.Id && person.Name && namesPerson(typed, titleWords(person.Name).text));
  const used = new Set<JellyfinItem>();
  const people: SearchPerson[] = [];
  const add = (person: JellyfinItem, photo?: string) => {
    used.add(person);
    const tag = person.ImageTags?.Primary;
    const imageUrl = tag
      ? `/api/library/images/${encodeURIComponent(person.Id!)}?tag=${encodeURIComponent(tag)}`
      : photo;
    people.push({ id: person.Id!, name: person.Name!, ...(imageUrl ? { imageUrl } : {}) });
  };
  for (const person of tmdb) {
    if (!namesPerson(typed, titleWords(person.name).text)) continue;
    const photo = tmdbPhoto(person.profile_path);
    const same = owned.find((mine) => !used.has(mine) && providerString(mine, "tmdb") === String(person.id))
      ?? owned.find((mine) => !used.has(mine) && !providerString(mine, "tmdb") && mine.Name === person.name);
    if (same) add(same, photo);
    else people.push({ id: `tmdb-${person.id}`, name: person.name, ...(photo ? { imageUrl: photo } : {}) });
  }
  for (const person of owned) if (!used.has(person)) add(person);
  // Surnames before first names: "Kurosawa" is nobody's first name.
  return people
    .map((person, index) => ({ person, index, exact: isPersonsName(query, person.name) ? 0 : 1 }))
    .sort((a, b) => a.exact - b.exact || a.index - b.index)
    .slice(0, MAX_PEOPLE)
    .map(({ person }) => person);
}
