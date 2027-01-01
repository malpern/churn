/**
 * API versions. Clients that ship separately from the server (TV apps, for
 * example) call `/api/v1/...`; the dashboard, which always ships with the
 * server, keeps calling `/api/...`, which is always the newest version.
 *
 * Today `/api/v1/...` and `/api/...` are the same routes: a versioned URL is
 * rewritten before routing, so nothing is registered twice. When a breaking
 * change is needed, the old shape stays available under its version number
 * (see "API versions" in server/README.md).
 */

/** Every version this server serves, oldest first. */
export const API_VERSIONS: readonly number[] = [1];
export const CURRENT_API_VERSION = API_VERSIONS[API_VERSIONS.length - 1]!;

const VERSIONED_PATH = /^\/api\/v(0|[1-9]\d*)(?=[/?]|$)/;

/**
 * The URL Fastify should route: `/api/v1/library?x` becomes `/api/library?x`.
 * URLs for versions this server doesn't serve are left as they are, so they
 * reach the not-found handler, which explains.
 */
export function routeUrlFor(url: string): string {
  const match = VERSIONED_PATH.exec(url);
  if (!match || !API_VERSIONS.includes(Number(match[1]))) {
    return url;
  }
  return `/api${url.slice(match[0].length)}`;
}

/** The version a URL asks for, when it asks for one this server lacks. */
export function unsupportedVersion(url: string): number | undefined {
  const match = VERSIONED_PATH.exec(url);
  if (!match) return undefined;
  const version = Number(match[1]);
  return API_VERSIONS.includes(version) ? undefined : version;
}

/**
 * Optional parts of the API a client can check for in `GET /api/meta`
 * before using them. Names are only ever added; a feature that goes away
 * does so in a new API version.
 */
export const API_FEATURES: readonly string[] = [
  // Apple TVs an administrator set up in Settings, to play titles on.
  "apple-tvs",
  // `commentary` and `unnamedAudio` on a movie, and `audio` tracks marked as commentary.
  "commentary",
  // `/api/settings/connections`, which a paired phone or computer may change
  // for an administrator, and `/api/film-ideas`.
  "connections",
  "device-pairing",
  // A paired app may list waiting devices and approve them.
  "device-approval",
  // Or make a pass that signs one new device in: `POST /api/tv/invites`.
  "device-invites",
  // Approve a device, or make a pass, for someone else in the household:
  // `/api/tv/people`, and `personId` on both.
  "device-people",
  // `GET /api/directors`: directors, each with a story at `/api/stories/:id`.
  "directors",
  "playback",
  // `?client=android` on the playback routes.
  "playback-client-android",
  // `?client=tvos` on the playback routes.
  "playback-client-tvos",
  "profiles",
  // `GET /api/ratings/movie/:tmdbId` and `/show/:tmdbId`.
  "ratings",
  "release-search",
  "requests",
  "stats",
  // `GET /api/stories`: long reads with movies in them.
  "stories",
  // `/api/trailers/:kind/:tmdbId`.
  "trailers",
  "vpn-check",
  // `/api/watch-later`: what the signed-in person means to watch.
  "watch-later",
  "iphone-downloads",
  // `/api/your-ratings`: what the signed-in person thought of what they watched.
  "your-ratings",
];
