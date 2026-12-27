// Rebuilds src/guide-directors.ts: the directors Churn offers a guide to. From
// Wikidata, which is in the public domain (CC0). Takes about a minute:
//   node scripts/build-guide-directors.mjs
// Fame is how many Wikipedias have an article; the most famous come first.
import { writeFile } from "node:fs/promises";

const FAME = [[18, 24], [24, 34], [34, 60], [60, 9999]];
const FEWEST_FILMS = 3;

// People described as directors, not everyone who once directed something, and
// nobody known for adult films.
const query = (from, below) => `SELECT ?fame ?article (COUNT(DISTINCT ?film) AS ?films) WHERE {
  ?item wdt:P106 wd:Q2526255; wikibase:sitelinks ?fame. FILTER(?fame >= ${from} && ?fame < ${below})
  ?item wdt:P4985 []. FILTER NOT EXISTS { ?item wdt:P106 wd:Q488111 }
  ?page schema:about ?item; schema:isPartOf <https://en.wikipedia.org/>; schema:name ?article.
  ?item schema:description ?is. FILTER(LANG(?is) = "en" && REGEX(?is, "director|filmmaker|film-maker|animator", "i"))
  ?film wdt:P57 ?item. } GROUP BY ?item ?fame ?article`;

async function ask([from, below]) {
  const response = await fetch("https://query.wikidata.org/sparql", {
    method: "POST",
    headers: { accept: "application/sparql-results+json", "user-agent": "title-list-builder/1.0" },
    body: new URLSearchParams({ query: query(from, below) }),
    signal: AbortSignal.timeout(70_000),
  });
  if (!response.ok) throw new Error(`Wikidata answered HTTP ${response.status}`);
  return (await response.json()).results.bindings.map(({ fame, article, films }) =>
    ({ article: article.value, fame: Number(fame.value), films: Number(films.value) }));
}

const found = [];
for (const range of FAME) found.push(...await ask(range));
const directors = found
  .filter(({ article, films }) => films >= FEWEST_FILMS && !/[|\n`\\$]/.test(article))
  .sort((a, b) => b.fame - a.fame || (a.article < b.article ? -1 : 1))
  .map(({ article }) => article);
if (directors.length < 1_500) throw new Error(`Only ${directors.length} directors`);
await writeFile(new URL("../src/guide-directors.ts", import.meta.url), `// Made by scripts/build-guide-directors.mjs from Wikidata (CC0). Don't edit by hand.
/** Directors by their article on the English Wikipedia, most famous first, one to a line. */
export const GUIDE_DIRECTORS = \`${directors.join("\n")}\`;
`);
console.log(`${directors.length} directors`);
