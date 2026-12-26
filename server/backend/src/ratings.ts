import type { RatingsResponse, Review } from "./types.js";
import type { ConnectionStore } from "./connections.js";
import { metadataScores } from "./radarr-metadata.js";
import {
  MdblistError,
  mdblistTitle,
  needsRenewal,
  renewMdblist,
  type MdblistRating,
  type MdblistTitle,
} from "./upstream/mdblist.js";
import { articleExcerpts, shorten, titleLinks, type Excerpt, type TitleLinks } from "./wikipedia-reviews.js";

/** Scores move slowly, and MDBList allows keeping them up to a week. */
const TTL_MS = 24 * 60 * 60 * 1000;
/** After a failure, so an outage doesn't hide reviews all day. */
const RETRY_MS = 5 * 60 * 1000;
const MOST_TITLES = 500;
const MOST_REVIEWS = 12;
/** Rotten Tomatoes calls a film fresh from here up. */
const FRESH = 60;
/** The audience's score is worth a second number only when it says something different. */
export const WORTH_SAYING = 20;
/** MDBList's number for reviews by Rotten Tomatoes' critics; the others are from members of Trakt and TMDB. */
const FROM_CRITICS = 3;

export type TitleKind = "movie" | "show";

export interface RatingsService {
  get(kind: TitleKind, tmdbId: number): Promise<RatingsResponse>;
  /** True when MDBList has stopped accepting the connection. */
  refused(): boolean;
  /** Forget everything that came from MDBList, when it is connected or disconnected. */
  forget(): void;
}

export function createRatingsService(options: {
  connections: ConnectionStore;
  timeoutMs: number;
  mdblistClientId?: string;
  now?: () => number;
  onWarning?: (message: string) => void;
}): RatingsService {
  const { connections, timeoutMs, mdblistClientId, onWarning = () => {} } = options;
  const now = options.now ?? Date.now;
  const open = new Map<string, Kept<{ links: TitleLinks; excerpts: Excerpt[] }>>();
  const mdblist = new Map<string, Kept<MdblistTitle | null>>();
  let refused = false;
  /** MDBList isn't asked again before this, after a refusal or a spent allowance. */
  let quietUntil = 0;
  let renewing: Promise<void> | null = null;

  async function fromWikipedia(kind: TitleKind, tmdbId: number) {
    return keep(open, `${kind}:${tmdbId}`, now, async () => {
      const links = await titleLinks(kind, tmdbId, timeoutMs);
      return { links, excerpts: links.article ? await articleExcerpts(links.article, timeoutMs) : [] };
    }).catch(() => ({ links: {}, excerpts: [] }));
  }

  async function fromMdblist(kind: TitleKind, tmdbId: number): Promise<MdblistTitle | null> {
    if (!connections.mdblist()) return null;
    try {
      return await keep(mdblist, `${kind}:${tmdbId}`, now, async () => {
        if (quietUntil > now()) throw new MdblistError("limit");
        const credential = await current();
        if (!credential) return null;
        const title = await mdblistTitle(kind, tmdbId, credential, timeoutMs);
        refused = false;
        return title;
      });
    } catch (error) {
      if (error instanceof MdblistError && error.kind !== "unreachable" && quietUntil <= now()) {
        quietUntil = now() + 15 * 60 * 1000;
        refused = error.kind === "refused";
        onWarning(refused ? "MDBList no longer accepts this connection." : "MDBList's allowance is used up for now.");
      }
      return null;
    }
  }

  async function current() {
    const credential = connections.mdblist()?.credential;
    if (!credential || !mdblistClientId || !needsRenewal(credential, now())) return credential;
    // One renewal at a time: a sign-in can be renewed only once.
    renewing ??= renewMdblist(mdblistClientId, credential, timeoutMs, now())
      .then((renewed) => connections.renewMdblist(credential, renewed))
      .finally(() => { renewing = null; });
    try {
      await renewing;
    } catch (error) {
      // Still good for a while when MDBList just couldn't be reached.
      if (credential.expiresAt <= now() || (error instanceof MdblistError && error.kind === "refused")) throw error;
    }
    return connections.mdblist()?.credential;
  }

  return {
    async get(kind, tmdbId) {
      const [scores, wikipedia, listed] = await Promise.all([
        kind === "movie" ? metadataScores(tmdbId, timeoutMs, now) : {},
        fromWikipedia(kind, tmdbId),
        fromMdblist(kind, tmdbId),
      ]);
      return combine(scores, wikipedia.links, wikipedia.excerpts, listed);
    },
    refused: () => refused,
    forget() {
      mdblist.clear();
      quietUntil = 0;
      refused = false;
    },
  };
}

interface Kept<T> {
  expires: number;
  value: Promise<T>;
}

/** One lookup per title, shared by everyone who opens its page at once. */
function keep<T>(cache: Map<string, Kept<T>>, key: string, now: () => number, load: () => Promise<T>): Promise<T> {
  const kept = cache.get(key);
  if (kept && kept.expires > now()) return kept.value;
  const entry: Kept<T> = { expires: now() + TTL_MS, value: load() };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MOST_TITLES) cache.delete(cache.keys().next().value!);
  entry.value.catch(() => { entry.expires = Math.min(entry.expires, now() + RETRY_MS); });
  return entry.value;
}

export function combine(
  scores: { critics?: number; metacritic?: number },
  links: TitleLinks,
  excerpts: Excerpt[],
  listed: MdblistTitle | null,
): RatingsResponse {
  const rating = (...sources: string[]): MdblistRating | undefined =>
    listed?.ratings?.find((entry) =>
      sources.includes(entry.source ?? "") && typeof entry.score === "number" && entry.score >= 0 && entry.score <= 100
      // Zero with nobody voting is how a missing score can look.
      && (entry.score > 0 || Boolean(entry.votes)));
  const tomatoes = rating("tomatoes");
  const popcorn = rating("popcorn", "tomatoesaudience");
  const critics = tomatoes?.score ?? scores.critics;
  const audience = popcorn?.score ?? undefined;
  const metacritic = rating("metacritic")?.score ?? scores.metacritic;
  const listedPath = [tomatoes?.url, popcorn?.url].find((url) => typeof url === "string" && /^\/(m|tv)\/[\w-]+/.test(url));
  const path = listedPath?.slice(1) ?? links.rottenTomatoes;
  const page = path ? `https://www.rottentomatoes.com/${path}` : undefined;

  const reviews: Review[] = excerpts.map(({ text, author, publication, url }) => ({ text, author, publication, url }));
  const quoted = new Set(reviews.map((review) => review.author?.toLowerCase()));
  for (const entry of page ? (listed?.reviews ?? []) : []) {
    if (reviews.length >= MOST_REVIEWS) break;
    const author = entry.author?.trim();
    const text = shorten(entry.content?.replace(/<[^>]+>/g, "") ?? "");
    if (entry.provider_id !== FROM_CRITICS || !author || !text || quoted.has(author.toLowerCase())) continue;
    quoted.add(author.toLowerCase());
    reviews.push({ text, author, url: `${page}/reviews` });
  }

  const gap = critics !== undefined && audience !== undefined ? Math.round(audience) - Math.round(critics) : 0;
  return {
    ...(critics !== undefined ? { critics: score(critics, tomatoes?.votes) } : {}),
    ...(audience !== undefined ? { audience: score(audience, popcorn?.votes) } : {}),
    ...(Math.abs(gap) >= WORTH_SAYING ? { split: gap > 0 ? "audience" as const : "critics" as const } : {}),
    ...(metacritic !== undefined ? { metacritic: Math.round(metacritic) } : {}),
    ...(page ? { rottenTomatoesUrl: page } : {}),
    reviews,
    sources: [
      ...(excerpts.length ? [{ name: "Wikipedia", url: `https://en.wikipedia.org/wiki/${encodeURIComponent((links.article ?? "").replace(/ /g, "_"))}` }] : []),
      ...(listed?.ratings?.length ? [{ name: "MDBList", url: "https://mdblist.com" }] : []),
    ],
  };
}

function score(value: number, count?: number | null): NonNullable<RatingsResponse["critics"]> {
  const rounded = Math.round(value);
  return { score: rounded, fresh: rounded >= FRESH, ...(count ? { count } : {}) };
}
