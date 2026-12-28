import { Type, type Static } from "typebox";

import { AuthUser } from "./auth.js";
import { ArrServiceState, model, ref, stringEnum } from "./common.js";
import { LibraryItem, LibraryState } from "./library.js";
import { SearchResult } from "./search.js";
import { StorySummary } from "./stories.js";

/** `GET /api/meta`: what this server's API offers, for clients to check at start. */
export const MetaResponse = model("MetaResponse", Type.Object({
  api: Type.Object({
    /** Every API version served, oldest first. Call `/api/v{n}/...`. */
    versions: Type.Array(Type.Number()),
    /** The newest version, which unversioned `/api/...` also serves. */
    current: Type.Number(),
  }),
  /** Optional parts of the API this server has. Names are only ever added. */
  features: Type.Array(Type.String()),
  /** Where to get Churn's iPhone, iPad and Apple TV app, if this server was told. */
  appLink: Type.Optional(Type.String()),
}));
export type MetaResponse = Static<typeof MetaResponse>;

export const RecommendationsResponse = model("RecommendationsResponse", Type.Object({
  /** Radarr's state; recommendations are movies only. */
  state: ArrServiceState,
  detail: Type.Optional(Type.String()),
  results: Type.Array(ref(SearchResult)),
  /** For results that came from a movie this person loved: its title. */
  because: Type.Optional(Type.Array(Type.Object({ tmdbId: Type.Number(), title: Type.String() }))),
}));
export type RecommendationsResponse = Static<typeof RecommendationsResponse>;

export const YourRatingsResponse = model("YourRatingsResponse", Type.Object({
  ratings: Type.Array(Type.Object({
    kind: stringEnum(["movie", "show"]),
    tmdbId: Type.Number(),
    /** Absent when this person was asked and didn't answer: don't ask again. */
    verdict: Type.Optional(stringEnum(["disliked", "liked", "loved"])),
  })),
}));
export type YourRatingsResponse = Static<typeof YourRatingsResponse>;

export const WatchLaterResponse = model("WatchLaterResponse", Type.Object({
  /** Newest first. `inLibrary` is null when Jellyfin couldn't be asked. */
  items: Type.Array(ref(SearchResult)),
}));
export type WatchLaterResponse = Static<typeof WatchLaterResponse>;

export const CollectionResponse = model("CollectionResponse", Type.Object({
  state: ArrServiceState,
  detail: Type.Optional(Type.String()),
  /** Absent when the movie is not part of a series. */
  collection: Type.Optional(Type.Object({
    tmdbId: Type.Number(),
    name: Type.String(),
    overview: Type.Optional(Type.String()),
    /** Every part in release order, owned ones marked and linked. */
    results: Type.Array(ref(SearchResult)),
  })),
}));
export type CollectionResponse = Static<typeof CollectionResponse>;

export const DiscoverRow = model("DiscoverRow", Type.Object({
  /** "trending", "popular", or "list:<Radarr import list id>". */
  id: Type.String(),
  title: Type.String(),
  subtitle: Type.Optional(Type.String()),
  results: Type.Array(ref(SearchResult)),
}));
export type DiscoverRow = Static<typeof DiscoverRow>;

export const MovieRowsResponse = model("MovieRowsResponse", Type.Object({
  /** Radarr's state; Discover is movies only. */
  state: ArrServiceState,
  detail: Type.Optional(Type.String()),
  rows: Type.Array(ref(DiscoverRow)),
}));
export type MovieRowsResponse = Static<typeof MovieRowsResponse>;

export const FavoriteMovieSummary = model("FavoriteMovieSummary", Type.Object({
  tmdbId: Type.Number(),
  title: Type.String(),
  year: Type.Optional(Type.Number()),
  genres: Type.Array(Type.String()),
  imageUrl: Type.Optional(Type.String()),
}));
export type FavoriteMovieSummary = Static<typeof FavoriteMovieSummary>;

export const HiddenMovie = model("HiddenMovie", Type.Object({
  /** Radarr's exclusion id, used to bring the movie back. */
  id: Type.Number(),
  tmdbId: Type.Number(),
  title: Type.String(),
  year: Type.Optional(Type.Number()),
}));
export type HiddenMovie = Static<typeof HiddenMovie>;

export const RecommendationPreferences = model("RecommendationPreferences", Type.Object({
  favorites: Type.Array(ref(FavoriteMovieSummary)),
  hidden: Type.Array(ref(HiddenMovie)),
  /** Radarr's state for the hidden list, which lives in Radarr. */
  hiddenState: ArrServiceState,
  hiddenDetail: Type.Optional(Type.String()),
}));
export type RecommendationPreferences = Static<typeof RecommendationPreferences>;

/** Someone credited on a movie or show, from Jellyfin. */
export const PersonCredit = model("PersonCredit", Type.Object({
  /** Jellyfin person id; the key of their page. */
  id: Type.String(),
  name: Type.String(),
  /** The character for cast, the job for crew. */
  role: Type.Optional(Type.String()),
  imageUrl: Type.Optional(Type.String()),
}));
export type PersonCredit = Static<typeof PersonCredit>;

export const CreditsResponse = model("CreditsResponse", Type.Object({
  state: LibraryState,
  detail: Type.Optional(Type.String()),
  cast: Type.Array(ref(PersonCredit)),
  /** Directors and writers. */
  crew: Type.Array(ref(PersonCredit)),
}));
export type CreditsResponse = Static<typeof CreditsResponse>;

export const PersonMoreState = model("PersonMoreState", stringEnum(["no_key", "no_tmdb_id", "invalid_key", "unavailable", "ok"]));
export type PersonMoreState = Static<typeof PersonMoreState>;

export const PersonResponse = model("PersonResponse", Type.Object({
  person: Type.Object({
    id: Type.String(),
    name: Type.String(),
    overview: Type.Optional(Type.String()),
    /** ISO date. */
    born: Type.Optional(Type.String()),
    birthplace: Type.Optional(Type.String()),
    imageUrl: Type.Optional(Type.String()),
    tmdbId: Type.Optional(Type.Number()),
  }),
  /** The story about them, for a director who has one. */
  story: Type.Optional(ref(StorySummary)),
  /** Their movies and shows the household has, newest first. */
  library: Type.Array(ref(LibraryItem)),
  /** The rest of their films, from TMDB; needs a TMDB key. */
  more: Type.Object({
    state: ref(PersonMoreState),
    results: Type.Array(ref(SearchResult)),
  }),
}));
export type PersonResponse = Static<typeof PersonResponse>;

export const TmdbSettingsResponse = model("TmdbSettingsResponse", Type.Object({
  configured: Type.Boolean(),
  addedAt: Type.Optional(Type.String()),
  addedBy: Type.Optional(Type.String()),
  /**
  * True when it is worth suggesting a key: none is set, and someone in the
  * household has finished something, so churn has been set up and used.
  */
  suggest: Type.Boolean(),
}));
export type TmdbSettingsResponse = Static<typeof TmdbSettingsResponse>;

export const Score = model("Score", Type.Object({
  /** Out of 100. */
  score: Type.Integer({ minimum: 0, maximum: 100 }),
  /** 60 or more: a red tomato or a full popcorn bucket, rather than a splat or a spilled one. */
  fresh: Type.Boolean(),
  /** How many reviews or ratings it comes from, when known. */
  count: Type.Optional(Type.Number()),
}));
export type Score = Static<typeof Score>;

export const Review = model("Review", Type.Object({
  /** A short quotation from the review. */
  text: Type.String(),
  author: Type.Optional(Type.String()),
  publication: Type.Optional(Type.String()),
  /** The full review, or the page that lists it. */
  url: Type.String(),
}));
export type Review = Static<typeof Review>;

/** What critics and audiences made of a title. Everything is left out when unknown. */
export const RatingsResponse = model("RatingsResponse", Type.Object({
  /** Rotten Tomatoes' critics. */
  critics: Type.Optional(ref(Score)),
  /** Rotten Tomatoes' audience. Needs MDBList. */
  audience: Type.Optional(ref(Score)),
  /** Who liked it more, only when the two are 20 or more points apart. */
  split: Type.Optional(stringEnum(["audience", "critics"])),
  metacritic: Type.Optional(Type.Number()),
  rottenTomatoesUrl: Type.Optional(Type.String()),
  reviews: Type.Array(ref(Review)),
  /** Who to credit for what is shown. */
  sources: Type.Array(Type.Object({ name: Type.String(), url: Type.String() })),
}));
export type RatingsResponse = Static<typeof RatingsResponse>;

export const FilmIdeasResponse = model("FilmIdeasResponse", Type.Object({
  /**
   * `ready`: nobody has asked about this film, and asking is allowed. `off`: not connected or
   * switched off. `limit`: this month's limit is spent.
   */
  state: stringEnum(["ok", "ready", "off", "limit", "refused", "unavailable"]),
  ideas: Type.Array(Type.Object({ reason: Type.String(), result: ref(SearchResult) })),
}));
export type FilmIdeasResponse = Static<typeof FilmIdeasResponse>;

/** A short introduction to a film. While `writing`, only the pieces finished so far. */
export const TitleNotesResponse = model("TitleNotesResponse", Type.Object({
  /**
   * `ready`: nobody has asked about this film, and asking is allowed. `writing`: ask again in a
   * second. `unsourced`: too little is written about the film. The rest are as for film ideas.
   */
  state: stringEnum(["ok", "ready", "writing", "unsourced", "off", "limit", "refused", "unavailable"]),
  /** Why it is worth watching. */
  why: Type.Optional(Type.String()),
  /** What to look or listen for, without giving the story away. */
  notice: Type.Array(Type.Object({ heading: Type.String(), text: Type.String() })),
  /** Films it drew on, only where the source says so. */
  cameFrom: Type.Array(Type.Object({ reason: Type.String(), result: ref(SearchResult) })),
  /** Films that drew on it. */
  ledTo: Type.Array(Type.Object({ reason: Type.String(), result: ref(SearchResult) })),
  source: Type.Optional(Type.Object({ name: Type.String(), url: Type.String() })),
}));
export type TitleNotesResponse = Static<typeof TitleNotesResponse>;

export const TrailerResponse = model("TrailerResponse", Type.Object({
  state: stringEnum(["ok", "none"]),
  /** For opening it in YouTube, when there is no file to play. */
  youtubeId: Type.Optional(Type.String()),
  /** The trailer as a file, for any app to play. `off` unless an administrator turned it on; `available` once asked for with POST. */
  file: Type.Optional(stringEnum(["off", "available", "fetching", "ready", "failed"])),
  /** An MP4, when `file` is `ready`. Supports `Range` requests. */
  fileUrl: Type.Optional(Type.String()),
}));
export type TrailerResponse = Static<typeof TrailerResponse>;

export const Connection = model("Connection", Type.Object({
  /** `mdblist`, `tmdb`, `claude`, `trailers`, `home-assistant`. More may be added. */
  id: Type.String(),
  name: Type.String(),
  /** What it adds, in a few words. This, not the service's name, is what people choose. */
  adds: Type.String(),
  /** One sentence about that. */
  detail: Type.String(),
  /** What it costs and what the service is told, in one line. */
  note: Type.String(),
  state: stringEnum(["off", "connected", "refused"]),
  addedAt: Type.Optional(Type.String()),
  addedBy: Type.Optional(Type.String()),
  /** How to connect: paste a key, approve a code, turn it on, or only on the web. */
  methods: Type.Array(stringEnum(["key", "code", "switch", "web"])),
  /** Where to get a key. */
  keyUrl: Type.Optional(Type.String()),
  /** True when a title page may mention it, in one quiet line. */
  suggest: Type.Boolean(),
  /** For AI, which is off until it is turned on. */
  ai: Type.Optional(Type.Object({
    enabled: Type.Boolean(),
    monthlyLimitCents: Type.Number(),
    spentCents: Type.Number(),
  })),
}));
export type Connection = Static<typeof Connection>;

export const ConnectionsResponse = model("ConnectionsResponse", Type.Object({
  connections: Type.Array(ref(Connection)),
}));
export type ConnectionsResponse = Static<typeof ConnectionsResponse>;

export const ConnectionCodeResponse = model("ConnectionCodeResponse", Type.Object({
  id: Type.String(),
  code: Type.String(),
  /** Where to approve it, with the code filled in. */
  url: Type.String(),
  expiresInSeconds: Type.Number(),
}));
export type ConnectionCodeResponse = Static<typeof ConnectionCodeResponse>;

export const ConnectionCodeStatus = model("ConnectionCodeStatus", Type.Object({
  state: stringEnum(["waiting", "connected", "denied", "expired"]),
}));
export type ConnectionCodeStatus = Static<typeof ConnectionCodeStatus>;

export const AppleTvsResponse = model("AppleTvsResponse", Type.Object({
  /** The Apple TVs churn can open its app on. Empty unless an administrator set some up. */
  tvs: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
}));
export type AppleTvsResponse = Static<typeof AppleTvsResponse>;

export const HomeAssistantSettingsResponse = model("HomeAssistantSettingsResponse", Type.Object({
  configured: Type.Boolean(),
  address: Type.Optional(Type.String()),
  addedAt: Type.Optional(Type.String()),
  addedBy: Type.Optional(Type.String()),
  /** Why Home Assistant couldn't be asked just now. */
  problem: Type.Optional(Type.String()),
  /** What Home Assistant has, and which of them churn may use. */
  tvs: Type.Array(Type.Object({ id: Type.String(), name: Type.String(), chosen: Type.Boolean() })),
}));
export type HomeAssistantSettingsResponse = Static<typeof HomeAssistantSettingsResponse>;

export const FoundHomeAssistantsResponse = model("FoundHomeAssistantsResponse", Type.Object({
  /** The Home Assistants announcing themselves on churn's network. */
  found: Type.Array(Type.Object({ name: Type.String(), address: Type.String() })),
}));
export type FoundHomeAssistantsResponse = Static<typeof FoundHomeAssistantsResponse>;

export const HomeAssistantSignInResponse = model("HomeAssistantSignInResponse", Type.Object({
  /** Home Assistant's sign-in page. It sends the browser back to churn. */
  url: Type.String(),
}));
export type HomeAssistantSignInResponse = Static<typeof HomeAssistantSignInResponse>;

export const LearnInterestsResponse = model("LearnInterestsResponse", Type.Object({
  text: Type.String(),
  updatedAt: Type.Optional(Type.String()),
  /** What churn read from the text; these steer the Learn page. */
  topics: Type.Array(Type.String()),
}));
export type LearnInterestsResponse = Static<typeof LearnInterestsResponse>;

export const LearnState = model("LearnState", stringEnum(["ok", "no_key", "invalid_key", "unavailable"]));
export type LearnState = Static<typeof LearnState>;

export const LearnResponse = model("LearnResponse", Type.Object({
  state: ref(LearnState),
  interests: Type.Object({
    set: Type.Boolean(),
    topics: Type.Array(Type.String()),
    /** Topics TMDB had no keyword or no good documentaries for. */
    unmatched: Type.Array(Type.String()),
  }),
  rows: Type.Array(ref(DiscoverRow)),
  subjects: Type.Array(Type.Object({
    id: Type.String(),
    label: Type.String(),
  })),
}));
export type LearnResponse = Static<typeof LearnResponse>;

export const LearnSubjectResponse = model("LearnSubjectResponse", Type.Object({
  state: ref(LearnState),
  subject: Type.Object({
    id: Type.String(),
    label: Type.String(),
  }),
  rows: Type.Array(ref(DiscoverRow)),
}));
export type LearnSubjectResponse = Static<typeof LearnSubjectResponse>;

/** A TV; a phone or tablet; a computer. */
export const DeviceKind = model("DeviceKind", stringEnum(["tv", "phone", "computer"]));
export type DeviceKind = Static<typeof DeviceKind>;

/** `POST /api/tv/pair/start`: a device asks to be paired. */
export const PairingStartRequest = model("PairingStartRequest", Type.Object({
  /** What to call the device in the dashboard, such as "Living Room TV". */
  deviceName: Type.String(),
  /**
  * What sort of device it is; "tv" if left out. Only a phone or a computer
  * may later sign in other devices.
  */
  deviceKind: Type.Optional(ref(DeviceKind)),
  /**
  * Ask the person's phones to sign it in (a push to each phone that asked
  * for sign-in alerts). Always so for a TV; a computer asks when its person
  * chose to sign in from their iPhone rather than with a passkey here.
  */
  askPhones: Type.Optional(Type.Boolean()),
}));
export type PairingStartRequest = Static<typeof PairingStartRequest>;

export const PairingStartResponse = model("PairingStartResponse", Type.Object({
  /** Six characters to show on the TV; someone signed in approves it. */
  code: Type.String(),
  /** Keep private: only the device polls with it, in `x-churn-pair-token`. */
  pollToken: Type.String(),
  /** ISO time the code stops working. */
  expiresAt: Type.String(),
  /** Where to approve it, relative to the server: put it in a QR code. */
  approvePath: Type.String(),
  /**
  * A page that signs this same device in, in one step with a passkey: open it
  * in a browser sheet on the device, with `&token=<pollToken>` added (it stays
  * in the address's fragment, so it never reaches the server). The page
  * redirects to `churn://signed-in` when done.
  */
  signInPath: Type.String(),
  /** How often to poll `GET /api/tv/pair/{code}`. */
  pollIntervalSeconds: Type.Number(),
}));
export type PairingStartResponse = Static<typeof PairingStartResponse>;

/**
 * `GET /api/tv/pair/{code}`, polled by the device. `approved` comes exactly
 * once, with the device's token; after that, or after `denied`, the code is
 * gone and polling it returns 404.
 */
export const PairingStatusResponse = model("PairingStatusResponse", Type.Object({
  status: stringEnum(["pending", "approved", "denied"]),
  /** Send as `Authorization: Bearer <token>` on every request. */
  token: Type.Optional(Type.String()),
  user: Type.Optional(ref(AuthUser)),
  /** ISO time the token stops working if the device goes unused. */
  expiresAt: Type.Optional(Type.String()),
}));
export type PairingStatusResponse = Static<typeof PairingStatusResponse>;

export const WaitingPairing = model("WaitingPairing", Type.Object({
  code: Type.String(),
  deviceName: Type.String(),
  expiresAt: Type.String(),
}));
export type WaitingPairing = Static<typeof WaitingPairing>;

/**
 * `GET /api/tv/pairings/waiting`: devices waiting to be signed in, which a
 * signed-in phone or computer may approve.
 */
export const WaitingPairingsResponse = model("WaitingPairingsResponse", Type.Object({
  pairings: Type.Array(ref(WaitingPairing)),
}));
export type WaitingPairingsResponse = Static<typeof WaitingPairingsResponse>;

/** Someone in the household whose devices an administrator may sign in. */
export const DevicePerson = model("DevicePerson", Type.Object({
  id: Type.String(),
  name: Type.String(),
}));
export type DevicePerson = Static<typeof DevicePerson>;

/** `GET /api/tv/people`: everyone but administrators, who sign in their own. */
export const DevicePeopleResponse = model("DevicePeopleResponse", Type.Object({
  people: Type.Array(ref(DevicePerson)),
}));
export type DevicePeopleResponse = Static<typeof DevicePeopleResponse>;

/** Who a device or pass is for; the person asking, if left out. */
export const DeviceForRequest = model("DeviceForRequest", Type.Object({
  personId: Type.Optional(Type.String()),
}));
export type DeviceForRequest = Static<typeof DeviceForRequest>;

/**
 * `POST /api/tv/invites`: a pass that signs in one new device, as the person
 * asking within half an hour, or as `personId` within three days. Show it as
 * a QR code of `path`, or send it as a link.
 */
export const DeviceInviteResponse = model("DeviceInviteResponse", Type.Object({
  id: Type.String(),
  /** Keep private until it's shown to the person whose device it is for. */
  pass: Type.String(),
  /** The page that gets the app and hands it the pass, relative to the server. */
  path: Type.String(),
  /** ISO time the pass stops working. */
  expiresAt: Type.String(),
}));
export type DeviceInviteResponse = Static<typeof DeviceInviteResponse>;

/** `GET /api/tv/invites/{id}`, for whoever made it: has it been used yet? */
export const DeviceInviteStatusResponse = model("DeviceInviteStatusResponse", Type.Object({
  status: stringEnum(["waiting", "used"]),
  /** The device it signed in. */
  deviceName: Type.Optional(Type.String()),
}));
export type DeviceInviteStatusResponse = Static<typeof DeviceInviteStatusResponse>;

/** `GET /api/tv/pair/{code}/preview`: what the device's own sign-in page shows. */
export const PairingPreviewResponse = model("PairingPreviewResponse", Type.Object({
  deviceName: Type.String(),
  status: stringEnum(["pending", "approved", "denied"]),
  /** ISO time the code stops working. */
  expiresAt: Type.String(),
}));
export type PairingPreviewResponse = Static<typeof PairingPreviewResponse>;

/** `GET /api/tv/pair/{code}/details`: what a person is about to approve. */
export const PairingDetailsResponse = model("PairingDetailsResponse", Type.Object({
  code: Type.String(),
  deviceName: Type.String(),
  status: stringEnum(["pending", "approved", "denied"]),
  expiresAt: Type.String(),
}));
export type PairingDetailsResponse = Static<typeof PairingDetailsResponse>;

/** A paired device, as listed in the dashboard. */
export const PairedDevice = model("PairedDevice", Type.Object({
  id: Type.String(),
  name: Type.String(),
  user: Type.Object({
    id: Type.String(),
    name: Type.String(),
  }),
  /** ISO times. */
  pairedAt: Type.String(),
  lastSeenAt: Type.String(),
}));
export type PairedDevice = Static<typeof PairedDevice>;

export const PairingApproveResponse = model("PairingApproveResponse", Type.Object({
  status: Type.Literal("approved"),
  device: ref(PairedDevice),
}));
export type PairingApproveResponse = Static<typeof PairingApproveResponse>;

export const PairedDevicesResponse = model("PairedDevicesResponse", Type.Object({
  devices: Type.Array(ref(PairedDevice)),
}));
export type PairedDevicesResponse = Static<typeof PairedDevicesResponse>;
