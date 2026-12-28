import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from "@simplewebauthn/browser";
import createClient from "openapi-fetch";

import { directFormatsParam } from "@/lib/playback-support";

import type { components, paths } from "./generated/openapi";
import type {
  SearchResult,
  AddIndexerInput,
  CreateRequestInput,
  GrabMovieReleaseInput,
  GrabShowReleaseInput,
  LoginInput,
  PasskeyEnrollInput,
  PasswordChangeInput,
  PlaybackQuality,
  PlaybackReport,
  ProfileLoginInput,
  ShowSource,
} from "./types";

type Schemas = components["schemas"];
type ArrService = "sonarr" | "radarr";
type MovieSource = "jellyfin" | "radarr";

export class ApiClientError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
  }
}

const api = createClient<paths>({ baseUrl: "/api", headers: { accept: "application/json" } });

api.use({
  onResponse({ response, schemaPath }) {
    // A failed sign-in is not an expired session.
    if (response.status === 401 && schemaPath !== "/auth/login") {
      window.dispatchEvent(new Event("churn:unauthorized"));
    }
  },
});

interface ApiResult<T> {
  data?: T;
  error?: unknown;
  response: Response;
}

/** The response body, or an `ApiClientError` carrying the server's message. */
async function unwrap<T>(request: Promise<ApiResult<T>>): Promise<T> {
  const { data, error, response } = await request;
  if (!response.ok) {
    const details = isErrorEnvelope(error) ? error.error : undefined;
    throw new ApiClientError(
      details?.message ?? `Request failed with HTTP ${response.status}`,
      response.status,
      details?.code,
    );
  }
  return data as T;
}

/** For routes that answer 204. */
async function unwrapEmpty(request: Promise<ApiResult<unknown>>): Promise<null> {
  await unwrap(request);
  return null;
}

function isErrorEnvelope(value: unknown): value is { error: { code?: string; message?: string } } {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    typeof value.error === "object" &&
    value.error !== null
  );
}

// Sign-in

export const fetchSession = () => unwrap(api.GET("/auth/session"));

export const login = (input: LoginInput) => unwrap(api.POST("/auth/login", { body: input }));

export const logout = () => unwrapEmpty(api.POST("/auth/logout"));

export const fetchProfiles = () => unwrap(api.GET("/auth/profiles"));

export const profileLogin = (input: ProfileLoginInput) =>
  unwrap(api.POST("/auth/profile-login", { body: input }));

export const changePassword = (input: PasswordChangeInput) =>
  unwrap(api.POST("/auth/profile-password", { body: input }));

// Passkeys. The contract describes WebAuthn messages more loosely than
// SimpleWebAuthn, which produces and checks them, so its types are used here.

export const fetchPasskeyAvailability = () => unwrap(api.GET("/auth/passkeys/available"));

export const fetchPasskeys = () => unwrap(api.GET("/auth/passkeys"));

export const beginPasskeyLogin = async () =>
  (await unwrap(
    api.POST("/auth/passkeys/authenticate/options"),
  )) as PublicKeyCredentialRequestOptionsJSON;

export const finishPasskeyLogin = (credential: AuthenticationResponseJSON) =>
  unwrap(
    api.POST("/auth/passkeys/authenticate/verify", {
      body: credential as Schemas["PasskeyAuthenticationResult"],
    }),
  );

export const beginPasskeyRegistration = async (input: PasskeyEnrollInput) =>
  (await unwrap(
    api.POST("/auth/passkeys/register/options", { body: input }),
  )) as PublicKeyCredentialCreationOptionsJSON;

export const finishPasskeyRegistration = (credential: RegistrationResponseJSON) =>
  unwrap(
    api.POST("/auth/passkeys/register/verify", {
      body: credential as Schemas["PasskeyRegistrationResult"],
    }),
  );

export const cancelPasskeyRegistration = () =>
  unwrapEmpty(api.POST("/auth/passkeys/register/cancel"));

export const removePasskey = (id: string) =>
  unwrapEmpty(api.DELETE("/auth/passkeys/{id}", { params: { path: { id } } }));

export const updatePasskeyOrigin = (origin: string) =>
  unwrap(api.PUT("/auth/passkeys/origin", { body: { origin } }));

// People

export const fetchManagedProfiles = () => unwrap(api.GET("/profiles"));

export const createProfile = (name: string) => unwrap(api.POST("/profiles", { body: { name } }));

export const resetProfilePin = (id: string) =>
  unwrap(api.POST("/profiles/{id}/pin", { params: { path: { id } } }));

export const deleteProfile = (id: string) =>
  unwrapEmpty(api.DELETE("/profiles/{id}", { params: { path: { id } } }));

// Status

export const fetchStatus = () => unwrap(api.GET("/status"));

export const fetchStats = () => unwrap(api.GET("/stats"));

export const fetchVpnStatus = () => unwrap(api.GET("/vpn"));

export const fetchActivity = () => unwrap(api.GET("/activity"));

// Library

export const fetchLibrary = () => unwrap(api.GET("/library"));

export const fetchResume = () => unwrap(api.GET("/library/resume"));

export const fetchRequestedLibrary = () => unwrap(api.GET("/library/requested"));

export const cancelLibraryItem = (service: ArrService, id: number) =>
  unwrap(
    api.DELETE("/library/requested/{service}/{id}", {
      params: { path: { service, id: String(id) } },
    }),
  );

export const cancelJellyfinLibraryItem = (itemId: string) =>
  unwrap(api.DELETE("/library/jellyfin/{itemId}", { params: { path: { itemId } } }));

// Search and requests

export const fetchSearch = (query: string) =>
  unwrap(api.GET("/search", { params: { query: { q: query } } }));

export const fetchDiscover = (
  filters: {
    kind?: "movie" | "series";
    genre?: string;
    minVotes?: number;
    minRating?: number;
    page?: number;
    pageSize?: number;
  } = {},
) =>
  unwrap(
    api.GET("/discover", {
      params: {
        query: {
          ...(filters.kind ? { kind: filters.kind } : {}),
          ...(filters.genre ? { genre: filters.genre } : {}),
          ...(filters.minVotes === undefined ? {} : { minVotes: String(filters.minVotes) }),
          ...(filters.minRating === undefined ? {} : { minRating: String(filters.minRating) }),
          ...(filters.page === undefined ? {} : { page: String(filters.page) }),
          ...(filters.pageSize === undefined ? {} : { pageSize: String(filters.pageSize) }),
        },
      },
    }),
  );

export const fetchRequestOptions = () => unwrap(api.GET("/requests/options"));

export const createRequest = (input: CreateRequestInput) =>
  unwrap(api.POST("/requests", { body: input }));

// Movies

export const fetchMovie = (source: MovieSource, id: string) =>
  unwrap(api.GET("/library/movies/{source}/{id}", { params: { path: { source, id } } }));

export const fetchMovieDownload = (source: MovieSource, id: string) =>
  unwrap(api.GET("/library/movies/{source}/{id}/download", { params: { path: { source, id } } }));

export const cancelMovieDownload = (source: MovieSource, id: string) =>
  unwrap(
    api.DELETE("/library/movies/{source}/{id}/download", { params: { path: { source, id } } }),
  );

export const fetchMovieReleases = (movieId: number) =>
  unwrap(
    api.GET("/library/movies/{id}/releases", { params: { path: { id: String(movieId) } } }),
  );

export const refreshMovieReleases = (movieId: number) =>
  unwrap(
    api.POST("/library/movies/{id}/releases/refresh", {
      params: { path: { id: String(movieId) } },
    }),
  );

export const grabMovieRelease = (movieId: number, input: GrabMovieReleaseInput) =>
  unwrap(
    api.POST("/library/movies/{id}/releases/grab", {
      params: { path: { id: String(movieId) } },
      body: input,
    }),
  );

// Shows

export const fetchShow = (source: ShowSource, id: string) =>
  unwrap(api.GET("/library/shows/{source}/{id}", { params: { path: { source, id } } }));

export const fetchShowDownloads = (source: ShowSource, id: string) =>
  unwrap(api.GET("/library/shows/{source}/{id}/downloads", { params: { path: { source, id } } }));

export const cancelEpisodeDownload = (
  seriesId: number,
  seasonNumber: number,
  episodeNumber: number,
) =>
  unwrap(
    api.DELETE("/library/shows/{source}/{id}/episodes/{season}/{episode}/download", {
      params: {
        path: {
          source: "sonarr",
          id: String(seriesId),
          season: String(seasonNumber),
          episode: String(episodeNumber),
        },
      },
    }),
  );

/** Parameters for one season's releases, or one episode's. */
function showReleaseParams(seriesId: number, seasonNumber: number, episodeNumber?: number) {
  return {
    path: { source: "sonarr" as const, id: String(seriesId) },
    query: {
      season: String(seasonNumber),
      episode: episodeNumber === undefined ? undefined : String(episodeNumber),
    },
  };
}

export const fetchSeasonReleases = (seriesId: number, seasonNumber: number) =>
  unwrap(
    api.GET("/library/shows/{source}/{id}/releases", {
      params: showReleaseParams(seriesId, seasonNumber),
    }),
  );

export const refreshSeasonReleases = (seriesId: number, seasonNumber: number) =>
  unwrap(
    api.POST("/library/shows/{source}/{id}/releases/refresh", {
      params: showReleaseParams(seriesId, seasonNumber),
    }),
  );

export const fetchEpisodeReleases = (
  seriesId: number,
  seasonNumber: number,
  episodeNumber: number,
) =>
  unwrap(
    api.GET("/library/shows/{source}/{id}/releases", {
      params: showReleaseParams(seriesId, seasonNumber, episodeNumber),
    }),
  );

export const refreshEpisodeReleases = (
  seriesId: number,
  seasonNumber: number,
  episodeNumber: number,
) =>
  unwrap(
    api.POST("/library/shows/{source}/{id}/releases/refresh", {
      params: showReleaseParams(seriesId, seasonNumber, episodeNumber),
    }),
  );

export const grabShowRelease = (source: "sonarr", id: string, input: GrabShowReleaseInput) =>
  unwrap(
    api.POST("/library/shows/{source}/{id}/releases/grab", {
      params: { path: { source, id } },
      body: input,
    }),
  );

// Playback

export const fetchPlayback = (
  itemId: string,
  { quality, audio, subtitle }: { quality?: PlaybackQuality; audio?: number; subtitle?: number } = {},
) =>
  unwrap(
    api.GET("/playback/items/{itemId}", {
      params: {
        path: { itemId },
        query: {
          ...(quality === undefined || quality === "max"
            ? { direct: directFormatsParam(itemId) }
            : { quality }),
          audio: audio?.toString(),
          subtitle: subtitle?.toString(),
        },
      },
    }),
  );

export const reportPlaybackStart = (itemId: string, body: PlaybackReport) =>
  unwrapEmpty(api.POST("/playback/items/{itemId}/start", { params: { path: { itemId } }, body }));

export const reportPlaybackProgress = (itemId: string, body: PlaybackReport) =>
  unwrapEmpty(
    api.POST("/playback/items/{itemId}/progress", { params: { path: { itemId } }, body }),
  );

export const reportPlaybackStop = (itemId: string, body: PlaybackReport) =>
  unwrapEmpty(api.POST("/playback/items/{itemId}/stop", { params: { path: { itemId } }, body }));

// Indexers

export const fetchIndexers = () => unwrap(api.GET("/indexers"));

export const fetchIndexerCatalog = () => unwrap(api.GET("/indexers/catalog"));

export const addIndexer = (input: AddIndexerInput) =>
  unwrap(api.POST("/indexers", { body: input }));

export const setIndexerEnabled = (id: number, enabled: boolean) =>
  unwrap(api.PATCH("/indexers/{id}", { params: { path: { id: String(id) } }, body: { enabled } }));

export const testIndexer = (id: number) =>
  unwrap(api.POST("/indexers/{id}/test", { params: { path: { id: String(id) } } }));

export const removeIndexer = (id: number) =>
  unwrapEmpty(api.DELETE("/indexers/{id}", { params: { path: { id: String(id) } } }));

// Disk share

export const fetchDiskShare = () => unwrap(api.GET("/disk-share"));

export const fetchDeleteSuggestions = (service: ArrService, arrId: number) =>
  unwrap(
    api.GET("/disk-share/suggestions", { params: { query: { service, id: String(arrId) } } }),
  );

export const fetchDiskShareAdmin = () => unwrap(api.GET("/disk-share/admin"));

export const updateDiskShareSettings = (input: { enabled: boolean }) =>
  unwrap(api.PUT("/disk-share/settings", { body: input }));

export const setDiskShareLimit = (profileId: string, limitBytes: number | null) =>
  unwrap(
    api.PUT("/disk-share/users/{profileId}", {
      params: { path: { profileId } },
      body: { limitBytes },
    }),
  );

// Churn Home recommendations, discovery and profiles.
export const fetchMovieRecommendations = () => unwrap(api.GET("/recommendations/movies"));
export const fetchMovieCollection = (tmdbId: number) =>
  unwrap(api.GET("/recommendations/collection/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const fetchSimilarMovies = (tmdbId: number) =>
  unwrap(api.GET("/recommendations/similar/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const fetchDiscoverMovies = () => unwrap(api.GET("/discover/movies"));
export const fetchRecommendationPreferences = () => unwrap(api.GET("/recommendations/preferences"));
export const addFavoriteMovie = ({ tmdbId, ...body }: Schemas["FavoriteMovieSummary"]) =>
  unwrap(api.PUT("/recommendations/favorites/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } }, body }));
export const removeFavoriteMovie = (tmdbId: number) =>
  unwrap(api.DELETE("/recommendations/favorites/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const hideRecommendation = (body: Omit<Schemas["HiddenMovie"], "id">) =>
  unwrap(api.POST("/recommendations/hidden", { body }));
export const unhideRecommendation = (id: number) =>
  unwrapEmpty(api.DELETE("/recommendations/hidden/{id}", { params: { path: { id: String(id) } } }));
export const fetchCast = (itemId: string) => unwrap(api.GET("/cast/{itemId}", { params: { path: { itemId } } }));
export const fetchPerson = (personId: string) => unwrap(api.GET("/person/{personId}", { params: { path: { personId } } }));
export const fetchTmdbSettings = () => unwrap(api.GET("/settings/tmdb"));
export const fetchRatings = (kind: "movie" | "show", tmdbId: number) =>
  unwrap(api.GET("/ratings/{kind}/{tmdbId}", { params: { path: { kind, tmdbId: String(tmdbId) } } }));
type RatedTitle = { kind: "movie" | "show"; tmdbId: number; title: string; year?: number; genres?: string[] };
const ratedPath = ({ kind, tmdbId }: Pick<RatedTitle, "kind" | "tmdbId">) => ({ path: { kind, tmdbId: String(tmdbId) } });
export const fetchYourRatings = () => unwrap(api.GET("/your-ratings"));
export const rateTitle = ({ title, year, genres, ...id }: RatedTitle, verdict: "disliked" | "liked" | "loved") =>
  unwrap(api.PUT("/your-ratings/{kind}/{tmdbId}", { params: ratedPath(id), body: { title, year, genres, verdict } }));
export const clearYourRating = (title: RatedTitle) =>
  unwrap(api.DELETE("/your-ratings/{kind}/{tmdbId}", { params: ratedPath(title) }));
export const rememberAsked = ({ title, year, genres, ...id }: RatedTitle) =>
  unwrap(api.POST("/your-ratings/{kind}/{tmdbId}/asked", { params: ratedPath(id), body: { title, year, genres } }));
export const fetchWatchLater = () => unwrap(api.GET("/watch-later"));
/** `key` is a search result's: `movie:` and TMDB's id, or `series:` and TVDB's. */
const savedPath = (key: string) => {
  const [kind = "", id = ""] = key.split(":");
  return { path: { kind, id } };
};
export const saveForLater = ({ key, title, year, overview, imageUrl, tmdbId }: SearchResult) =>
  unwrap(api.PUT("/watch-later/{kind}/{id}", { params: savedPath(key), body: { title, year, overview, imageUrl, tmdbId } }));
export const removeFromWatchLater = (key: string) =>
  unwrap(api.DELETE("/watch-later/{kind}/{id}", { params: savedPath(key) }));
export const fetchFilmIdeas = (tmdbId: number) =>
  unwrap(api.GET("/film-ideas/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const askForFilmIdeas = (tmdbId: number) =>
  unwrap(api.POST("/film-ideas/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const fetchTitleNotes = (tmdbId: number) =>
  unwrap(api.GET("/title-notes/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const askForTitleNotes = (tmdbId: number) =>
  unwrap(api.POST("/title-notes/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
const trailerOf = ({ kind, tmdbId, itemId }: { kind: "movie" | "show"; tmdbId?: number; itemId?: string }) => ({
  // Zero is for a show known only by its place in the library.
  params: { path: { kind, tmdbId: String(tmdbId ?? 0) }, query: itemId === undefined ? {} : { itemId } },
});
/** Whether there is a trailer, and how it can be watched. */
export const fetchTrailer = (of: Parameters<typeof trailerOf>[0]) =>
  unwrap(api.GET("/trailers/{kind}/{tmdbId}", trailerOf(of)));
/** Has churn fetch it, and answers when it's here. Ask again if it is still on its way. */
export const askForTrailer = (of: Parameters<typeof trailerOf>[0], when: "now" | "early" = "now") => {
  const { params: { path, query } } = trailerOf(of);
  return unwrap(api.POST("/trailers/{kind}/{tmdbId}", {
    params: { path, query: { ...query, ...(when === "early" ? { early: "1" } : { wait: "1" }) } },
  }));
};
export const fetchConnections = () => unwrap(api.GET("/settings/connections"));
export const connectWithKey = (id: string, apiKey: string) =>
  unwrap(api.PUT("/settings/connections/{id}", { params: { path: { id } }, body: { apiKey } }));
export const turnOnConnection = (id: string) =>
  unwrap(api.POST("/settings/connections/{id}/on", { params: { path: { id } } }));
export const disconnectService = (id: string) =>
  unwrap(api.DELETE("/settings/connections/{id}", { params: { path: { id } } }));
export const saveAiOptions = (body: { enabled: boolean; monthlyLimitCents: number }) =>
  unwrap(api.PUT("/settings/connections/claude/options", { body }));
export const stopSuggestingConnection = (id: string) =>
  unwrap(api.POST("/settings/connections/{id}/quiet", { params: { path: { id } } }));
export const startConnectionCode = () => unwrap(api.POST("/settings/connections/mdblist/code"));
export const pollConnectionCode = (codeId: string) =>
  unwrap(api.GET("/settings/connections/mdblist/code/{codeId}", { params: { path: { codeId } } }));
export const fetchHomeAssistantSettings = () => unwrap(api.GET("/settings/home-assistant"));
export const connectHomeAssistant = (body: { address: string; token: string }) =>
  unwrap(api.PUT("/settings/home-assistant", { body }));
export const findHomeAssistants = () => unwrap(api.GET("/settings/home-assistant/found"));
export const startHomeAssistantSignIn = (address: string) =>
  unwrap(api.POST("/settings/home-assistant/sign-in", { body: { address } }));
export const chooseAppleTvs = (ids: string[]) => unwrap(api.PUT("/settings/home-assistant/tvs", { body: { ids } }));
export const disconnectHomeAssistant = () => unwrap(api.DELETE("/settings/home-assistant"));
export const fetchStories = () => unwrap(api.GET("/stories"));
export const fetchDirectors = () => unwrap(api.GET("/directors"));
export const fetchStory = (id: string) => unwrap(api.GET("/stories/{id}", { params: { path: { id } } }));
export const fetchGuides = () => unwrap(api.GET("/guides"));
export const fetchMovieGuides = (tmdbId: number) =>
  unwrap(api.GET("/guides/movie/{tmdbId}", { params: { path: { tmdbId: String(tmdbId) } } }));
export const fetchGuide = (id: string) => unwrap(api.GET("/guides/{id}", { params: { path: { id } } }));
/** A subject's films, and where to go next. */
export const fetchGuideFilms = (id: string) => unwrap(api.GET("/guides/{id}/films", { params: { path: { id } } }));
/** Has a guide written, which costs the household a little. */
export const askForGuide = (id: string) => unwrap(api.POST("/guides/{id}", { params: { path: { id } } }));
export const fetchLearn = () => unwrap(api.GET("/learn"));
export const fetchLearnSubject = (subjectId: string) =>
  unwrap(api.GET("/learn/subjects/{subjectId}", { params: { path: { subjectId } } }));
export const fetchLearnInterests = () => unwrap(api.GET("/learn/interests"));
export const saveLearnInterests = (text: string) => unwrap(api.PUT("/learn/interests", { body: { text } }));

// Device pairing. The preview must never consume the single-use device token.
export const fetchPairingDetails = (code: string) =>
  unwrap(api.GET("/tv/pair/{code}/details", { params: { path: { code } } }));
export const fetchMeta = () => unwrap(api.GET("/meta"));
export const previewPairing = (code: string, token: string) =>
  unwrap(api.GET("/tv/pair/{code}/preview", { params: { path: { code }, header: { "x-churn-pair-token": token } } }));
export const approvePairing = (code: string) =>
  unwrap(api.POST("/tv/pair/{code}/approve", { params: { path: { code } }, body: {} }));
export const denyPairing = (code: string) =>
  unwrapEmpty(api.POST("/tv/pair/{code}/deny", { params: { path: { code } } }));
export const fetchPairedDevices = () => unwrap(api.GET("/tv/devices"));
export const revokePairedDevice = (id: string) =>
  unwrapEmpty(api.DELETE("/tv/devices/{id}", { params: { path: { id } } }));
