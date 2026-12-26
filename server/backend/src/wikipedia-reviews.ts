/**
 * Short quotations from published reviews, as the English Wikipedia article on
 * a film or show gives them in its reception section, each with a link to the
 * review itself. Needs no account.
 */
const WIKIDATA = "https://www.wikidata.org/w/api.php";
const WIKIPEDIA = "https://en.wikipedia.org/w/api.php";
const HEADERS = { "user-agent": "Churn/1.0 (self-hosted media server)", accept: "application/json" };

/** Long enough to say something, short enough to be a quotation. */
const SHORTEST = 30;
export const LONGEST = 160;
const MOST = 8;

export interface Excerpt {
  text: string;
  author?: string;
  publication?: string;
  url: string;
}

export interface TitleLinks {
  /** The article's title on the English Wikipedia. */
  article?: string;
  /** Rotten Tomatoes' own id, such as `m/past_lives`. */
  rottenTomatoes?: string;
}

async function query<T>(base: string, params: Record<string, string>, timeoutMs: number): Promise<T> {
  const response = await fetch(`${base}?${new URLSearchParams({ format: "json", formatversion: "2", ...params })}`, {
    headers: HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`Wikimedia answered ${response.status}`);
  return (await response.json()) as T;
}

/** Find a title by its TMDB id, through Wikidata, so a remake is never mistaken for the original. */
export async function titleLinks(kind: "movie" | "show", tmdbId: number, timeoutMs: number): Promise<TitleLinks> {
  const property = kind === "movie" ? "P4947" : "P4983";
  const found = await query<{ query?: { search?: Array<{ title?: string }> } }>(WIKIDATA, {
    action: "query", list: "search", srsearch: `haswbstatement:${property}=${tmdbId}`, srlimit: "2",
  }, timeoutMs);
  const matches = found.query?.search ?? [];
  const id = matches[0]?.title;
  if (matches.length !== 1 || !id || !/^Q\d+$/.test(id)) return {};
  const answer = await query<{
    entities?: Record<string, {
      sitelinks?: { enwiki?: { title?: string } };
      claims?: Record<string, Array<{ mainsnak?: { datavalue?: { value?: unknown } } }>>;
    }>;
  }>(WIKIDATA, { action: "wbgetentities", ids: id, props: "sitelinks|claims", sitefilter: "enwiki" }, timeoutMs);
  const entity = answer.entities?.[id];
  const tomatoes = entity?.claims?.P1258?.[0]?.mainsnak?.datavalue?.value;
  return {
    ...(entity?.sitelinks?.enwiki?.title ? { article: entity.sitelinks.enwiki.title } : {}),
    ...(typeof tomatoes === "string" && /^(m|tv)\/[\w-]+$/.test(tomatoes) ? { rottenTomatoes: tomatoes } : {}),
  };
}

export async function articleExcerpts(article: string, timeoutMs: number): Promise<Excerpt[]> {
  const answer = await query<{
    query?: { pages?: Array<{ revisions?: Array<{ slots?: { main?: { content?: string } } }> }> };
  }>(WIKIPEDIA, {
    action: "query", prop: "revisions", rvprop: "content", rvslots: "main", redirects: "1", titles: article,
  }, timeoutMs);
  return findExcerpts(answer.query?.pages?.[0]?.revisions?.[0]?.slots?.main?.content ?? "");
}

/** A whole article as plain text, with its headings as `== Heading ==`. */
export async function articleText(article: string, timeoutMs: number): Promise<string> {
  const answer = await query<{ query?: { pages?: Array<{ extract?: string }> } }>(WIKIPEDIA, {
    action: "query", prop: "extracts", explaintext: "1", redirects: "1", titles: article,
  }, timeoutMs);
  return answer.query?.pages?.[0]?.extract ?? "";
}

export const wikipediaPage = (article: string) =>
  `https://en.wikipedia.org/wiki/${encodeURIComponent(article.replace(/ /g, "_")).replace(/%2C/g, ",").replace(/%3A/g, ":")}`;

interface Source {
  url: string;
  author?: string;
  last?: string;
  publication: string;
}

/** Not reviews: scores, box office, shops. */
const NOT_A_REVIEW =
  /rotten ?tomatoes|metacritic|cinemascore|box office|the numbers|imdb|youtube|twitter|amazon|deadline|posttrak|facebook|instagram/i;

/** Quotations in an article's reception section whose source is a review the text names. */
export function findExcerpts(wikitext: string): Excerpt[] {
  // Set apart references first, so a quotation is only ever paired with the one that follows it.
  const named = new Map<string, Source | null>();
  const sources: Array<Source | null> = [];
  const later: Array<{ index: number; name: string }> = [];
  const marked = wikitext
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<ref([^>]*?)\/>|<ref([^>]*)>([\s\S]*?)<\/ref>/gi, (_, alone?: string, open?: string, body?: string) => {
      const name = /name\s*=\s*"?([^"/>]+?)"?\s*$/i.exec((alone ?? open ?? "").trim())?.[1]?.trim();
      const source = body === undefined ? null : parseSource(body);
      if (name && body !== undefined) named.set(name, source);
      if (name && body === undefined) later.push({ index: sources.length, name });
      sources.push(source);
      return `\u0001${sources.length - 1}\u0002`;
    });
  for (const { index, name } of later) sources[index] = named.get(name) ?? null;

  const excerpts: Excerpt[] = [];
  const seen = new Set<string>();
  for (const paragraph of reception(marked).split(/\n+/)) {
    const text = plain(paragraph);
    for (const match of text.matchAll(/["\u201c]([^"\u201c\u201d]{30,900})["\u201d][.,;]?\s*((?:\u0001\d+\u0002\s*)+)/g)) {
      const source = [...match[2]!.matchAll(/\u0001(\d+)\u0002/g)].map((ref) => sources[Number(ref[1])]).find(Boolean);
      if (!source || NOT_A_REVIEW.test(source.publication) || seen.has(source.publication.toLowerCase())) continue;
      // The words between the last reference and the quotation must name the critic or the
      // publication. Otherwise it may be anyone the review quotes, not the reviewer.
      const before = text.slice(0, match.index).split("\u0002").pop()!.toLowerCase();
      const named = [source.last, source.publication.replace(/^the /i, "")]
        .some((name) => name && name.length > 2 && before.includes(name.toLowerCase()));
      const quote = isSentence(match[1]!) ? shorten(match[1]!) : null;
      if (!named || !quote) continue;
      seen.add(source.publication.toLowerCase());
      excerpts.push({
        text: quote,
        ...(source.author ? { author: source.author } : {}),
        publication: source.publication,
        url: source.url,
      });
      if (excerpts.length === MOST) return excerpts;
    }
  }
  return excerpts;
}

/** The part of the article about its reviews, without box office or audience sections. */
function reception(text: string): string {
  const parts = text.split(/^(={2,5})\s*(.+?)\s*\1\s*$/m);
  let kept = "";
  // [before, "==", "Heading", body, "==", "Heading", body, ...]
  for (let index = 1; index < parts.length; index += 3) {
    const heading = parts[index + 1]!;
    if (/audience|box office|controvers|accolade|award|top ten/i.test(heading)) continue;
    if (/recepti|critic|review|acclaim|reapprais/i.test(heading)) kept += `${parts[index + 2]}\n`;
  }
  return kept;
}

function plain(text: string): string {
  let result = text;
  // Templates nest, so innermost first.
  for (let before = ""; before !== result; ) {
    before = result;
    result = result.replace(/\{\{[^{}]*\}\}/g, "");
  }
  return result
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1")
    .replace(/'{2,}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function parseSource(body: string): Source | null {
  const cite = /\{\{\s*cite (?:web|news|magazine|journal)\b([\s\S]*)\}\}/i.exec(body)?.[1];
  if (!cite) return null;
  const field = (names: string) => {
    const value = new RegExp(`\\|\\s*(?:${names})\\s*=((?:\\[\\[[^\\]]*\\]\\]|\\{\\{[^}]*\\}\\}|[^|])*)`, "i").exec(cite)?.[1];
    return value === undefined ? "" : plain(value).trim();
  };
  const url = field("url");
  const publication = field("work|website|newspaper|magazine|journal").replace(/\s*\(.*\)$/, "") || field("publisher");
  if (!publication || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) return null;
  const last = field("last1?|surname1?");
  const first = field("first1?|given1?");
  const author = [first, last].filter(Boolean).join(" ") || field("author1?");
  return {
    url,
    publication,
    ...(author ? { author, last: last || author.split(" ").pop()! } : {}),
  };
}

/**
 * Whether a quotation stands on its own. One that starts mid-sentence can mean
 * the opposite of the review: "great show of wit here" after the word "no".
 * A name, such as a list the film is on, isn't a quotation at all.
 */
function isSentence(quote: string): boolean {
  const words = quote.trim().split(/\s+/).filter((word) => /^\p{L}{4,}/u.test(word));
  const capitals = words.filter((word) => /^\p{Lu}/u.test(word)).length;
  return /^[\p{Lu}\d]/u.test(quote.trim()) && capitals < words.length * 0.6;
}

/** The first sentence or so of a quotation, cut at a word when even that is long. */
export function shorten(quote: string): string | null {
  const text = quote.replace(/\s+/g, " ").trim().replace(/[,;:]$/, "");
  if (text.length < SHORTEST) return null;
  if (text.length <= LONGEST) return text;
  const sentence = /^.{30,159}?[.!?](?=\s)/.exec(text)?.[0];
  if (sentence) return sentence;
  return `${text.slice(0, LONGEST - 1).replace(/\s+\S*$/, "").replace(/[,;:\s\u2013\u2014-]+$/, "")}\u2026`;
}
