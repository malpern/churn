// Rebuilds src/well-known-names.ts: well-known films, shows and film people,
// which search uses to finish a title and to ask "did you mean". From Wikidata,
// which is in the public domain (CC0). Takes a few minutes:
//   node scripts/build-well-known.mjs
// Fame is how many Wikipedias have an article; the most famous come first.
import { writeFile } from "node:fs/promises";

const FILMS = ["Q11424", "Q24869", "Q506240", "Q202866", "Q29168811"];
const SHOWS = ["Q5398426", "Q1259759", "Q581714", "Q63952888", "Q117467246"];

const title = (type, fame) => `SELECT ?item ?name ?fame WHERE {
  ?item wdt:P31 wd:${type}; wikibase:sitelinks ?fame. hint:Prior hint:rangeSafe true.
  FILTER(?fame >= ${fame}) ?item rdfs:label ?name. FILTER(LANG(?name) IN ("en", "mul")) }`;
// Only people with a TMDB page, and nobody known for adult films.
const person = (job, fame) => `SELECT ?item ?name ?fame WHERE {
  ?item wdt:P106 wd:${job}; wikibase:sitelinks ?fame. hint:Prior hint:rangeSafe true.
  FILTER(?fame >= ${fame}) ?item wdt:P4985 []. FILTER NOT EXISTS { ?item wdt:P106 wd:Q488111 }
  ?item rdfs:label ?name. FILTER(LANG(?name) IN ("en", "mul")) }`;

// A question it runs out of time for ends in the middle of the answer, so ask again.
async function ask(query, tries = 3) {
  try {
    return await askOnce(query);
  } catch (error) {
    if (tries <= 1) throw error;
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return ask(query, tries - 1);
  }
}

async function askOnce(query) {
  const response = await fetch("https://query.wikidata.org/sparql", {
    method: "POST",
    headers: { accept: "application/sparql-results+json", "user-agent": "title-list-builder/1.0" },
    body: new URLSearchParams({ query }),
    signal: AbortSignal.timeout(70_000),
  });
  if (!response.ok) throw new Error(`Wikidata answered HTTP ${response.status}`);
  // A name that is the same in every language is kept only as "mul".
  const items = new Map();
  for (const { item, name, fame } of (await response.json()).results.bindings) {
    if (name["xml:lang"] === "en" || !items.has(item.value)) items.set(item.value, [name.value.trim(), Number(fame.value)]);
  }
  return [...items.values()];
}

function byFame(lists) {
  const fame = new Map();
  for (const [name, count] of lists.flat()) {
    if (name.length < 2 || name.length > 80 || /[\n`\\$]/.test(name)) continue;
    fame.set(name, Math.max(count, fame.get(name) ?? 0));
  }
  return [...fame].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name]) => name);
}

async function all(queries) {
  const answers = [];
  for (const query of queries) answers.push(await ask(query));
  return byFame(answers);
}

const [titles, people] = await Promise.all([
  all([...FILMS.map((type) => title(type, 15)), ...SHOWS.map((type) => title(type, 12))]),
  all([person("Q2526255", 25), person("Q10800557", 35), person("Q33999", 60)]),
]);
if (titles.length < 10_000 || people.length < 3_000) throw new Error(`Only ${titles.length} titles and ${people.length} people`);
await writeFile(new URL("../src/well-known-names.ts", import.meta.url), `// Made by scripts/build-well-known.mjs from Wikidata (CC0). Don't edit by hand.
/** Well-known films and shows, most famous first, one to a line. */
export const WELL_KNOWN_TITLES = \`${titles.join("\n")}\`;

/** Well-known actors and directors, most famous first, one to a line. */
export const WELL_KNOWN_PEOPLE = \`${people.join("\n")}\`;
`);
console.log(`${titles.length} titles, ${people.length} people`);
