/**
 * Demo mode (`npm run dev:demo -w frontend`): the dashboard with made-up data
 * and no Churn server, for looking at the UI and for the browser tests in
 * `e2e/`. It answers GETs from the fixtures below and refuses every change,
 * so nothing a test clicks can reach a real service.
 */
import type { Plugin } from "vite";

const NOW = "2026-12-07T12:00:00.000Z";
const ME = { id: "u1", name: "Sam", isAdmin: true };
const PALETTE = ["#7a3b2e", "#2e4a7a", "#3b6b4a", "#6b3b6b", "#7a6a2e", "#2e6b6b", "#4a3b7a", "#7a2e4a"];

/** Poster art drawn here, so the demo needs no network. */
function poster(title: string, index: number): string {
  return `/demo/poster/${index}.svg?t=${encodeURIComponent(title)}`;
}

export const DEMO_MOVIES = ["Arrival", "Paddington 2", "Dune: Part Two", "The Iron Giant", "Spirited Away", "Knives Out", "Moonlight", "Heat", "Amélie", "Inside Out", "Past Lives", "Sicario", "Up", "Her"];
export const DEMO_SHOWS = ["Severance", "The Bear", "Bluey", "Slow Horses", "Andor", "Shōgun", "Reservation Dogs", "Mythic Quest", "Taskmaster"];

const library = [
  ...DEMO_MOVIES.map((name, i) => ({ id: `m${i}`, name, type: "Movie", tmdbId: i + 1, year: 2000 + i, imageUrl: poster(name, i), overview: `${name}, a film.`, runtimeMinutes: 100 + i })),
  ...DEMO_SHOWS.map((name, i) => ({ id: `s${i}`, name, type: "Series", tmdbId: 95396 + i, year: 2015 + i, imageUrl: poster(name, i + 3) })),
];

/** Made-up reviews from made-up papers. */
const DEMO_REVIEWS = [
  { text: "A patient film about a man and a lamp, and somehow never a dull one.", author: "Robin Vale", publication: "The Demo Gazette", url: "https://example.com/reviews/1" },
  { text: "Two hours of fog. The fog is very good.", author: "Jo March", publication: "Harbour Weekly", url: "https://example.com/reviews/2" },
  { text: "It asks for your patience and does not always earn it back.", author: "Lee Stone", url: "https://example.com/reviews/3" },
];

const optional = (id: string, name: string, adds: string, detail: string, note: string, more: object = {}) => ({
  id, name, adds, detail, note, state: "off", methods: ["key"], keyUrl: "https://example.com/key", suggest: false, ...more,
});
const DEMO_CONNECTIONS = [
  optional("mdblist", "MDBList", "Ratings and reviews", "See what audiences thought too, with more reviews and scores for shows.", "Free. MDBList is told which titles are opened, never by whom.", { suggest: true }),
  optional("claude", "Claude", "Film notes and guides from Claude", "Short introductions to movies, what to watch after them, and guides to a director or genre.", "The only extra that costs money: a few cents of Claude API credit for each new movie, and about 50 cents for a guide, which includes searching the web. Claude Max plans include some each month. Claude is sent the title or subject and its Wikipedia article, never who asked.", { suggest: true }),
  optional("tmdb", "TMDB", "Full filmographies", "See everything an actor or director has made, not only what you have.", "Free. TMDB is told which people are looked up, never by whom.", { state: "connected", addedBy: "Sam", addedAt: NOW }),
  optional("trailers", "YouTube", "Trailers", "Play trailers inside Churn on every device. Without it, they open in YouTube.", "Free. Your server gets the trailer from YouTube, which YouTube’s terms don’t allow. It may stop working at times.", { methods: ["switch"], keyUrl: undefined }),
  optional("home-assistant", "Home Assistant", "Open Churn on Apple TV", "Start something from your phone, even when Churn isn’t open on the TV.", "Free. Nothing leaves your home network.", { methods: ["web"], keyUrl: undefined }),
];

const subject = (title: string) => ({
  state: "ready", id: title.toLowerCase().replaceAll(" ", "-"), title, subtitle: "Everybody has a plan, and it is always raining.", imageUrl: poster("", title.length),
});

const activity = [
  { key: "a1", kind: "movie", title: "Perfect Days", year: 2023, progress: 42, status: "downloading", downloadClients: ["qbittorrent"], protocols: ["torrent"], queueCount: 1, service: "radarr", movieId: 41, downloadSpeedBytes: 4_200_000, sizeBytes: 3e9, sizeLeftBytes: 1.7e9, timeLeft: "00:07:10", imageUrl: poster("Perfect Days", 5) },
  { key: "a2", kind: "series", title: "Pluribus", year: 2025, progress: 10, status: "downloading", downloadClients: ["qbittorrent"], protocols: ["torrent"], queueCount: 1, service: "sonarr", seriesId: 9, seasons: [1], imageUrl: poster("Pluribus", 6) },
];

const requested = [
  { key: "r1", arrId: 77, available: false, kind: "movie", service: "radarr", title: "The Zone of Interest", year: 2023, addedBy: { id: "u1", name: "Sam" }, imageUrl: poster("The Zone of Interest", 2) },
];

const EPISODE_TITLES = ["Good News About Hell", "Half Loop", "In Perpetuity", "The You You Are", "The Grim Barbarity", "Hide and Seek", "Defiant Jazz", "What's for Dinner?", "The We We Are", "Cold Harbor"];

function episodes(season: number, count: number) {
  return Array.from({ length: count }, (_, i) => ({
    key: `e${season}-${i + 1}`,
    seasonNumber: season,
    episodeNumber: i + 1,
    title: EPISODE_TITLES[i % EPISODE_TITLES.length],
    availability: season === 2 && i > 5 ? "missing" : "jellyfin",
    jellyfinId: `ep${season}${i}`,
    runtimeMinutes: 50,
    overview: "Mark and the team find something unsettling about their work.",
    played: season === 1,
    progressPercent: season === 2 && i === 1 ? 40 : undefined,
  }));
}

const device = (id: string, name: string) => ({ id, name, pairedAt: NOW, lastSeenAt: NOW, user: { id: ME.id, name: ME.name } });

/** A made-up story: each kind of block, and movies the library has, lacks and is getting. */
const STORY = {
  id: "lighthouse-films", title: "Four Films That Keep the Light On", kicker: "Demo story",
  subtitle: "A made-up article showing what a story can hold", byline: "By Alex Example",
  source: { name: "The Demo Gazette", url: "https://example.com/lighthouse", date: "2026-12-05" },
  imageUrl: poster("", 1), imageCaption: "A lighthouse, drawn by the demo.",
  blocks: [
    { type: "text", text: "Some films wait up for you. This story is **made up**, and it links to [a film you have](movie:1), [one you don’t](movie:2), [one only mentioned](movie:4) and [the web](https://example.com/more).\n\nA second paragraph follows a blank line." },
    { type: "heading", text: "The Keeper (1998)" },
    { type: "image", imageUrl: poster("", 4), caption: "The lamp room.", credit: "Demo Pictures" },
    { type: "text", text: "**Role:** The keeper\n\n**Why it matters:** It is *very* quiet." },
    { type: "titles", titles: ["movie:1"] },
    { type: "heading", text: "Two About the Sea" },
    { type: "a-later-kind", text: "Never shown" },
    { type: "titles", titles: ["movie:2", "movie:3"] },
  ],
  titles: [
    { key: "movie:1", tmdbId: 1, title: "The Keeper", year: 1998, runtimeMinutes: 104, rating: 7.9, inLibrary: true, available: true, radarrId: 11, imageUrl: poster("The Keeper", 1) },
    { key: "movie:2", tmdbId: 2, title: "High Water", year: 2006, runtimeMinutes: 121, rating: 7.1, inLibrary: false, imageUrl: poster("High Water", 2) },
    { key: "movie:3", tmdbId: 3, title: "Low Water", year: 2007, runtimeMinutes: 118, inLibrary: true, available: false, radarrId: 13, imageUrl: poster("Low Water", 3) },
    { key: "movie:4", tmdbId: 4, title: "Fog Signal", year: 1971, runtimeMinutes: 96, rating: 6.8, inLibrary: false, imageUrl: poster("Fog Signal", 6) },
  ].map((title) => ({ kind: "movie", service: "radarr", ...title })),
  mentioned: ["movie:4"], libraryState: "ok", stories: [], watched: ["movie:1"],
};

/** Made-up directors, enough to fill the row and wrap the page. */
const DIRECTORS = ["Ada Example", "Bo Sample", "Cleo Placeholder", "Dev Specimen", "Esme Instance", "Finn Prototype", "Gus Template", "Hana Mockup"]
  .map((title, index) => ({
    id: title.toLowerCase().replace(" ", "-"), title,
    subtitle: ["Lighthouses, and the people who mind them", "Long takes and short tempers", "Every colour but green"][index % 3]!,
    imageUrl: poster("", index),
    films: ["The Long Lamp", "Fog Again", "Nobody's Harbour"].map((film, place) => ({ title: `${film} ${index + 1}`, imageUrl: poster("", index + place) })),
  }));

/** A made-up guide to made-up films. */
const GUIDE = {
  ...STORY, id: "lighthouse-noir", title: "Lighthouse noir", kicker: "Guide", subtitle: "Trouble, fog and one bad lamp",
  byline: "Written by Claude. It can be wrong.", source: { name: "From Wikipedia and the web", url: "https://en.wikipedia.org/" },
  imageCaption: undefined, mentioned: [],
  blocks: [
    { type: "heading", text: "Trouble after dark" },
    { type: "text", text: "People in these films want one quiet night, and never get it. Most were made quickly, on a single stretch of coast, with whatever weather turned up." },
    { type: "heading", text: "What to look for" },
    { type: "text", text: "Watch where the lamp is. In *The Keeper* it swings, and the room seems to swing with it, a trick learned from [Ada Example](story:ada-example). One critic calls the fog the best actor in all of them." },
    { type: "heading", text: "Where to start" },
    { type: "text", text: "Begin with *The Keeper*, the plainest and the best. Then try *Fog Signal* with the lights off." },
    { type: "titles", titles: ["movie:1", "movie:4", "movie:2"] },
    { type: "heading", text: "Read more" },
    { type: "text", text: "[Why the fog matters](https://example.com/fog), example.com\n\n[A lamp of one’s own](https://example.org/lamp), example.org" },
  ],
};

/** One that comes with Churn. */
const READY_GUIDE = {
  id: "heist-films", title: "Heist films", kicker: "Guide", subtitle: "A plan, a crew, and the one thing nobody thought of",
  imageUrl: poster("", 1),
};

/** A made-up subject's page: films in rows, whether or not there is a guide. */
const SUBJECT_FILMS = [["The Long Lamp", 1944], ["Night Harbour", 1950], ["The Second Lamp", 1947], ["Nobody’s Ferry", 1955], ["Fog Again", 1958], ["Salt Street", 1946]]
  .map(([title, year], index) => ({ key: `movie:${20 + index}`, kind: "movie", service: "radarr", tmdbId: 20 + index, title, year, inLibrary: false, imageUrl: poster(String(title), index) }));
const filmsOf = (id: string, title: string, related: string[]) => ({
  films: {
    id, title, subtitle: "Everybody has a plan, and it is always raining.", imageUrl: poster("", 2), mentioned: [], stories: [], libraryState: "ok", watched: ["movie:1"],
    titles: [STORY.titles[0], ...SUBJECT_FILMS],
    blocks: [
      { type: "heading", text: "Start Here" }, { type: "titles", titles: ["movie:1", "movie:20", "movie:21"] },
      { type: "heading", text: "Darker Still" }, { type: "titles", titles: ["movie:22", "movie:23", "movie:24", "movie:25"] },
    ],
  },
  related: related.map(subject),
});
/** After a finished guide, only what it doesn't show. */
const moreAfter = (id: string, title: string, related: string[]) => {
  const { films, ...rest } = filmsOf(id, title, related);
  return { ...rest, films: { ...films, subtitle: undefined, imageUrl: undefined, blocks: [{ type: "heading", text: "More to Watch" }, { type: "titles", titles: ["movie:20", "movie:21", "movie:22"] }] } };
};

const ROUTES: Record<string, unknown> = {
  "/api/guides/film-noir/films": filmsOf("film-noir", "Film noir", ["Giallo", "French New Wave", "Long takes", "Heist films"]),
  "/api/guides/long-takes/films": filmsOf("long-takes", "Long takes", ["Film noir"]),
  "/api/guides/heist-films/films": moreAfter("heist-films", "Heist films", ["Film noir", "Westerns", "Road movies", "Match cuts"]),
  "/api/guides/lighthouse-noir/films": moreAfter("lighthouse-noir", GUIDE.title, ["Film noir"]),
  "/api/guides": { guides: [READY_GUIDE, { id: GUIDE.id, title: GUIDE.title, kicker: GUIDE.kicker, subtitle: GUIDE.subtitle, imageUrl: GUIDE.imageUrl }],
    ideas: ["Film noir", "Long takes", "French New Wave", "Japanese cinema", "Heist films", "Unreliable narrator"].map(subject),
    groups: [
      { title: "Genres", subjects: [...["Film noir", "Giallo", "Heist films"].map(subject), { state: "ok", id: GUIDE.id, title: GUIDE.title, subtitle: GUIDE.subtitle, imageUrl: GUIDE.imageUrl }, ...["Road movies", "Sword-and-sandal", "Westerns"].map(subject)] },
      { title: "Movements", subjects: ["Dogme 95", "French New Wave", "Italian neorealism"].map(subject) },
      { title: "Countries", subjects: ["Japanese cinema", "Korean cinema", "Senegalese cinema"].map(subject) },
      { title: "Filmmaking", subjects: ["Long takes", "Match cuts", "Unreliable narrator"].map(subject) },
    ],
  },
  "/api/guides/lighthouse-noir": { state: "ok", id: GUIDE.id, title: GUIDE.title, story: GUIDE },
  "/api/guides/heist-films": { state: "ok", id: READY_GUIDE.id, title: READY_GUIDE.title, story: { ...GUIDE, ...READY_GUIDE } },
  "/api/guides/movie/1": { guides: [READY_GUIDE], stories: [{ ...DIRECTORS[0], kicker: "Directors" }] },
  "/api/guides/film-noir": { state: "ready", id: "film-noir", title: "Film noir" },
  "/api/directors": { directors: DIRECTORS },
  "/api/stories/ada-example": {
    ...STORY, id: "ada-example", title: "Ada Example", kicker: "Directors", subtitle: DIRECTORS[0]!.subtitle,
    byline: undefined, source: undefined, imageCaption: undefined, director: true,
  },
  "/api/stories": { stories: [{ id: STORY.id, title: STORY.title, kicker: STORY.kicker, subtitle: STORY.subtitle, imageUrl: STORY.imageUrl }] },
  [`/api/stories/${STORY.id}`]: STORY,
  "/api/auth/session": { authenticated: true, kind: "admin", user: ME },
  "/api/status": {
    checkedAt: NOW,
    services: [
      { id: "jellyfin", name: "Jellyfin", state: "ok", url: "http://jellyfin.demo" },
      { id: "sonarr", name: "Sonarr", state: "ok", url: "http://sonarr.demo" },
      { id: "radarr", name: "Radarr", state: "ok", url: "http://radarr.demo" },
    ],
  },
  "/api/library": { source: "jellyfin", state: "ok", items: library, total: library.length },
  "/api/library/requested": {
    checkedAt: NOW, items: requested, total: requested.length,
    services: [{ id: "sonarr", state: "ok", count: 0 }, { id: "radarr", state: "ok", count: 1 }],
  },
  "/api/activity": { checkedAt: NOW, items: activity, total: activity.length, services: [{ id: "qbittorrent", state: "ok", count: 2 }] },
  "/api/library/resume": {
    source: "jellyfin", state: "ok",
    items: [
      { id: "ep21", kind: "episode", title: "Severance", seriesId: "s0", seasonNumber: 2, episodeNumber: 2, episodeTitle: "Half Loop", playedPercentage: 40, positionTicks: 1.2e10, runtimeTicks: 3e10, imageUrl: poster("Severance", 3) },
      { id: "m0", kind: "movie", title: "Arrival", playedPercentage: 65, positionTicks: 4e10, runtimeTicks: 6.9e10, imageUrl: poster("Arrival", 0) },
    ],
  },
  "/api/library/movies/jellyfin/m0": {
    source: "jellyfin", state: "ok", jellyfinId: "m0", radarrId: 11, commentary: [{ index: 2, name: "Commentary 1" }],
    movie: { title: "The Keeper", year: 1998, runtimeMinutes: 104, rating: 7.9, tmdbId: 1, overview: "A lighthouse keeper refuses to leave.", imageUrl: poster("The Keeper", 1) },
  },
  "/api/library/movies/jellyfin/m0/download": { checkedAt: NOW, ready: true },
  "/api/library/shows/jellyfin/s0": {
    source: "jellyfin", state: "ok", defaultSeason: 2,
    series: { title: "Severance", year: 2022, tmdbId: 95396, network: "Apple TV+", rating: 8.7, imageUrl: poster("Severance", 3), overview: "Mark leads a team of office workers whose memories have been surgically divided between their work and personal lives." },
    seasons: [
      { seasonNumber: 1, name: "Season 1", episodeCount: 9, availableCount: 9, downloadingCount: 0 },
      { seasonNumber: 2, name: "Season 2", episodeCount: 10, availableCount: 6, downloadingCount: 0 },
    ],
    episodes: [...episodes(1, 9), ...episodes(2, 10)],
  },
  "/api/library/shows/jellyfin/s0/downloads": { ready: true, downloads: {} },
  "/api/tv/devices": { devices: [device("d1", "Living Room"), device("d2", "Churn on iPhone"), device("d3", "Churn on iPad")] },
  "/api/tv/pair/PHONE1/details": { code: "PHONE1", deviceName: "Churn on iPhone", expiresAt: NOW, status: "pending" },
  "/api/tv/pair/TVTV12/details": { code: "TVTV12", deviceName: "Living Room", expiresAt: NOW, status: "pending" },
  "/api/search": {
    query: "dune", searchedAt: NOW,
    services: [{ id: "radarr", state: "ok", count: 3 }, { id: "sonarr", state: "ok", count: 0 }],
    results: [
      { key: "k1", kind: "movie", service: "radarr", title: "Dune: Part Two", year: 2024, inLibrary: true, available: true, rating: 8.5, votes: 9000, overview: "Paul Atreides unites with the Fremen.", imageUrl: poster("Dune: Part Two", 1) },
      { key: "k2", kind: "movie", service: "radarr", title: "Dune", year: 2021, inLibrary: false, rating: 8.0, votes: 12000, overview: "A noble family becomes embroiled in a war.", imageUrl: poster("Dune", 4) },
      { key: "k3", kind: "movie", service: "radarr", title: "Dune", year: 1984, inLibrary: true, available: false, rating: 6.3, votes: 3000, overview: "Lynch's adaptation.", imageUrl: poster("Dune 1984", 7) },
    ],
  },
  "/api/person/p1": {
    person: { id: "p1", name: "Denis Villeneuve", born: "1967-10-03", birthplace: "Gentilly, Québec, Canada" },
    story: { ...DIRECTORS[0], title: "Denis Villeneuve", kicker: "Directors" },
    library: [
      { id: "m2", name: "Dune: Part Two", type: "Movie", year: 2024, imageUrl: poster("Dune: Part Two", 1) },
      { id: "m0", name: "Arrival", type: "Movie", year: 2016, imageUrl: poster("Arrival", 0) },
    ],
    more: { state: "ok", results: [
      { key: "k7", kind: "movie", service: "radarr", title: "Prisoners", year: 2013, inLibrary: false, rating: 8.2, votes: 850000, imageUrl: poster("Prisoners", 6) },
      { key: "k6", kind: "movie", service: "radarr", title: "Blade Runner 2049", year: 2017, inLibrary: false, rating: 8.0, votes: 700000, imageUrl: poster("Blade Runner 2049", 3) },
    ] },
  },
  "/api/ratings/movie/1": {
    critics: { score: 41, fresh: false, count: 128 }, audience: { score: 83, fresh: true, count: 2500 },
    split: "audience", metacritic: 48, rottenTomatoesUrl: "https://www.rottentomatoes.com/m/example",
    reviews: DEMO_REVIEWS, sources: [{ name: "Wikipedia", url: "https://en.wikipedia.org/" }, { name: "MDBList", url: "https://mdblist.com" }],
  },
  "/api/ratings/show/95396": { critics: { score: 96, fresh: true, count: 210 }, reviews: DEMO_REVIEWS.slice(0, 1), sources: [] },
  "/api/film-ideas/1": { state: "ready", ideas: [] },
  "/api/title-notes/1": { state: "ready", notice: [], cameFrom: [], ledTo: [] },
  "/api/trailers/movie/1": { state: "ok", youtubeId: "7W1m5ER3I1Y", file: "off" },
  "/api/watch-later": { items: [
    { key: "movie:9004", kind: "movie", service: "radarr", title: "Fog Signal", year: 1971, overview: "A ship answers a lighthouse that was put out years ago.", tmdbId: 9004, inLibrary: false, available: false, imageUrl: poster("Fog Signal", 6) },
    { key: "movie:1", kind: "movie", service: "radarr", title: "The Keeper", year: 1998, tmdbId: 1, inLibrary: true, available: true, imageUrl: poster("The Keeper", 1) },
  ] },
  "/api/your-ratings": { ratings: [{ kind: "show", tmdbId: 95396, verdict: "loved" }] },
  "/api/settings/connections": { connections: DEMO_CONNECTIONS },
  "/api/settings/tmdb": { configured: false, suggest: false },
  "/api/settings/home-assistant": { configured: false, tvs: [] },
  "/api/settings/home-assistant/found": { found: [{ name: "Home", address: "http://homeassistant.local:8123" }] },
  "/api/disk-share": { state: "ok", enabled: false, customLimit: false, downloadBytes: 0, libraryBytes: 0, limitBytes: null, nearLimit: false, remainingBytes: null, usedBytes: 0, usedPercent: null, userCount: 1 },
};

const SERVICES = [{ id: "radarr", state: "ok", count: 0 }, { id: "sonarr", state: "ok", count: 0 }];
/** A misspelt title and somebody's name; any other search is for Dune. */
const SEARCHES: Record<string, unknown> = {
  "film noir": {
    query: "film noir", searchedAt: NOW, services: SERVICES, people: [], peopleFirst: false, completions: [],
    results: [{ key: "k7", kind: "movie", service: "radarr", title: "Film Noir", year: 2007, inLibrary: false, rating: 6.1, votes: 900, imageUrl: poster("Film Noir", 4) }],
    guide: subject("Film noir"),
  },
  "long takes": {
    query: "long takes", searchedAt: NOW, services: SERVICES, people: [], peopleFirst: false, completions: [], results: [],
    guide: subject("Long takes"),
  },
  incepton: { query: "incepton", searchedAt: NOW, services: SERVICES, results: [], people: [], peopleFirst: false, didYouMean: "Inception", completions: [] },
  inception: {
    query: "Inception", searchedAt: NOW, services: SERVICES, people: [], peopleFirst: false, completions: [],
    results: [{ key: "k9", kind: "movie", service: "radarr", title: "Inception", year: 2010, inLibrary: false, rating: 8.8, votes: 2400000, imageUrl: poster("Inception", 2) }],
  },
  villeneuve: {
    query: "villeneuve", searchedAt: NOW, services: SERVICES, peopleFirst: true, completions: [],
    people: [{ id: "p1", name: "Denis Villeneuve" }, { id: "tmdb-2", name: "Annie Villeneuve" }],
    results: [{ key: "k8", kind: "movie", service: "radarr", title: "Villeneuve Pironi", year: 2022, inLibrary: false, rating: 7.9, votes: 900, imageUrl: poster("Villeneuve Pironi", 5) }],
  },
};

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function demoApi(): Plugin {
  return {
    name: "churn-demo-api",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://demo");
        if (url.pathname.startsWith("/demo/poster/")) {
          const index = Number(url.pathname.split("/").pop()?.replace(".svg", "")) || 0;
          const title = escapeXml(url.searchParams.get("t") ?? "");
          const color = PALETTE[index % PALETTE.length];
          res.setHeader("content-type", "image/svg+xml");
          res.end(
            `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}"/><stop offset="1" stop-color="#111"/></linearGradient></defs><rect width="400" height="600" fill="url(#g)"/><text x="200" y="520" font-family="Helvetica" font-size="34" font-weight="700" fill="#ffe0c2" text-anchor="middle">${title}</text></svg>`,
          );
          return;
        }
        if (!url.pathname.startsWith("/api/")) {
          next();
          return;
        }
        res.setHeader("content-type", "application/json");
        if (req.method !== "GET") {
          res.statusCode = 501;
          res.end(JSON.stringify({ error: { code: "demo", message: "The demo makes no changes." } }));
          return;
        }
        const query = url.searchParams.get("q")?.trim().toLowerCase();
        const body = (url.pathname === "/api/search" && query && SEARCHES[query]) || ROUTES[url.pathname];
        if (body === undefined) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { code: "not_found", message: "Not in the demo." } }));
          return;
        }
        res.end(JSON.stringify(body));
      });
    },
  };
}
