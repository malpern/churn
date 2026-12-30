import type { FastifyInstance, FastifySchema } from "fastify";
import { Type, type TSchema } from "typebox";

import { ErrorResponse, fileContent, noContent, ref, stringEnum } from "./schemas/common.js";
import * as models from "./schemas/deployment.js";

// The custom routes share the upstream OpenAPI generator. Keep validation in
// their handlers so existing clients receive the same detailed error codes.
const push = Type.Object({
  token: Type.String(),
  environment: stringEnum(["development", "production"]),
  bundleId: Type.String(),
});
const claim = Type.Object({ keys: Type.Array(Type.String()) });
const favorite = Type.Object({
  title: Type.String(), year: Type.Optional(Type.Number()),
  genres: Type.Optional(Type.Array(Type.String())), imageUrl: Type.Optional(Type.String()),
});
const favorites = Type.Object({ favorites: Type.Array(ref(models.FavoriteMovieSummary)) });
const ratedTitle = {
  title: Type.String(), year: Type.Optional(Type.Number()), genres: Type.Optional(Type.Array(Type.String())),
};
const trailerQuery = Type.Object({ itemId: Type.Optional(Type.String()) });
const askForTrailerQuery = Type.Object({
  itemId: Type.Optional(Type.String()),
  early: Type.Optional(Type.String({ description: "`1` for a page that is open, before anyone asks to watch. It may stay `available`." })),
  wait: Type.Optional(Type.String({ description: "`1` to be answered once it is ready, or after a few seconds." })),
});
const poll = Type.Object({ "x-churn-pair-token": Type.String() });

interface Route {
  id: string;
  result?: TSchema;
  body?: TSchema;
  public?: boolean;
  cookieOnly?: boolean;
  headers?: TSchema;
  query?: TSchema;
  /** The content type, when the answer is a file that supports ranges. */
  file?: string;
}

const routes: Record<string, Route> = {
  "GET /api/meta": { id: "getMeta", result: ref(models.MetaResponse), public: true },
  "POST /api/tv/pair/start": { id: "startPairing", result: ref(models.PairingStartResponse), body: ref(models.PairingStartRequest), public: true },
  "GET /api/tv/pair/:code": { id: "pollPairing", result: ref(models.PairingStatusResponse), headers: poll, public: true },
  "GET /api/tv/pair/:code/preview": { id: "previewPairing", result: ref(models.PairingPreviewResponse), headers: poll, public: true },
  "GET /api/tv/pair/:code/details": { id: "getPairingDetails", result: ref(models.PairingDetailsResponse), cookieOnly: true },
  "POST /api/tv/pair/:code/approve": { id: "approvePairing", result: ref(models.PairingApproveResponse), body: Type.Union([ref(models.DeviceForRequest), Type.Null()]) },
  "POST /api/tv/pair/:code/deny": { id: "denyPairing" },
  "POST /api/tv/pair/:code/use-invite": { id: "useDeviceInvite", headers: poll, body: Type.Object({ pass: Type.String() }), public: true },
  "POST /api/tv/invites": { id: "createDeviceInvite", result: ref(models.DeviceInviteResponse), body: Type.Union([ref(models.DeviceForRequest), Type.Null()]) },
  "GET /api/tv/invites/:id": { id: "getDeviceInvite", result: ref(models.DeviceInviteStatusResponse) },
  "GET /api/tv/people": { id: "listDevicePeople", result: ref(models.DevicePeopleResponse) },
  "POST /api/tv/people": { id: "addDevicePerson", result: ref(models.DevicePerson), body: Type.Object({ name: Type.String() }) },
  "GET /api/tv/pairings/waiting": { id: "listWaitingPairings", result: ref(models.WaitingPairingsResponse) },
  "GET /api/tv/devices": { id: "listPairedDevices", result: ref(models.PairedDevicesResponse), cookieOnly: true },
  "DELETE /api/tv/devices/:id": { id: "revokePairedDevice", cookieOnly: true },
  "POST /api/live-activity": { id: "registerLiveActivity", body: push },
  "DELETE /api/live-activity": { id: "removeLiveActivity" },
  "POST /api/sign-in-alerts": { id: "registerSignInAlerts", body: Type.Object({ ...push.properties, ready: Type.Optional(Type.Boolean()) }) },
  "POST /api/ready-alerts/claim": { id: "claimReadyTitles", body: Type.Object({
    keys: Type.Array(Type.String(), { maxItems: 200, description: "Use distinct title keys when supplying claimIds." }),
    claimIds: Type.Optional(Type.Array(Type.String({ pattern: "^[A-Za-z0-9_-]{1,64}$" }),
      { maxItems: 200, description: "One fresh ID per arrival in keys order. Reuse it only for retries of that arrival. Both arrays must have equal length." })),
  }), result: claim },
  "DELETE /api/sign-in-alerts": { id: "removeSignInAlerts" },
  "GET /api/recommendations/movies": { id: "recommendedMovies", result: ref(models.RecommendationsResponse) },
  "GET /api/recommendations/similar/:tmdbId": { id: "similarMovies", result: ref(models.RecommendationsResponse) },
  "GET /api/recommendations/collection/:tmdbId": { id: "movieCollection", result: ref(models.CollectionResponse) },
  "GET /api/recommendations/preferences": { id: "getRecommendationPreferences", result: ref(models.RecommendationPreferences) },
  "PUT /api/recommendations/favorites/:tmdbId": { id: "saveFavorite", result: favorites, body: favorite },
  "DELETE /api/recommendations/favorites/:tmdbId": { id: "removeFavorite", result: favorites },
  "POST /api/recommendations/hidden": { id: "hideMovie", result: ref(models.HiddenMovie), body: Type.Object({
    tmdbId: Type.Number(), title: Type.String(), year: Type.Optional(Type.Number()),
  }) },
  "DELETE /api/recommendations/hidden/:id": { id: "unhideMovie" },
  "GET /api/discover/movies": { id: "discoverMovies", result: ref(models.MovieRowsResponse) },
  "GET /api/cast/:itemId": { id: "getCast", result: ref(models.CreditsResponse) },
  "GET /api/person/:personId": { id: "getPerson", result: ref(models.PersonResponse) },
  "GET /api/settings/tmdb": { id: "getTmdbSettings", result: ref(models.TmdbSettingsResponse) },
  "PUT /api/settings/tmdb": { id: "saveTmdbKey", body: Type.Object({ apiKey: Type.String() }), result: ref(models.TmdbSettingsResponse) },
  "DELETE /api/settings/tmdb": { id: "removeTmdbKey", result: ref(models.TmdbSettingsResponse) },
  "GET /api/ratings/:kind/:tmdbId": { id: "getRatings", result: ref(models.RatingsResponse) },
  "GET /api/your-ratings": { id: "listYourRatings", result: ref(models.YourRatingsResponse) },
  "PUT /api/your-ratings/:kind/:tmdbId": { id: "rateTitle", result: ref(models.YourRatingsResponse), body: Type.Object({
    ...ratedTitle, verdict: stringEnum(["disliked", "liked", "loved"]),
  }) },
  "DELETE /api/your-ratings/:kind/:tmdbId": { id: "clearYourRating", result: ref(models.YourRatingsResponse) },
  "POST /api/your-ratings/:kind/:tmdbId/asked": { id: "rememberAsked", result: ref(models.YourRatingsResponse), body: Type.Object(ratedTitle) },
  "GET /api/iphone-downloads": { id: "downloadPhones", result: Type.Object({
    phones: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
  }) },
  "POST /api/iphone-downloads": { id: "queueMovies", body: Type.Object({
    phoneId: Type.String(), itemIds: Type.Array(Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }), { minItems: 1, maxItems: 50 }),
  }) },
  "POST /api/iphone-downloads/inbox": { id: "phoneMovieInbox", body: Type.Object({
    received: Type.Array(Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" }), { maxItems: 50 }),
  }), result: Type.Object({ phoneId: Type.String(), requests: Type.Array(Type.Object({ id: Type.String(), itemId: Type.String() })) }) },
  "GET /api/watch-later": { id: "listWatchLater", result: ref(models.WatchLaterResponse) },
  "PUT /api/watch-later/:kind/:id": { id: "saveForLater", result: ref(models.WatchLaterResponse), body: Type.Object({
    title: Type.String(), year: Type.Optional(Type.Integer()), overview: Type.Optional(Type.String()),
    imageUrl: Type.Optional(Type.String()), tmdbId: Type.Optional(Type.Integer()),
  }) },
  "DELETE /api/watch-later/:kind/:id": { id: "removeFromWatchLater", result: ref(models.WatchLaterResponse) },
  "GET /api/film-ideas/:tmdbId": { id: "getFilmIdeas", result: ref(models.FilmIdeasResponse) },
  "POST /api/film-ideas/:tmdbId": { id: "askForFilmIdeas", result: ref(models.FilmIdeasResponse) },
  "GET /api/title-notes/:tmdbId": { id: "getTitleNotes", result: ref(models.TitleNotesResponse) },
  "POST /api/title-notes/:tmdbId": { id: "askForTitleNotes", result: ref(models.TitleNotesResponse) },
  "GET /api/trailers/:kind/:tmdbId": { id: "getTrailer", result: ref(models.TrailerResponse), query: trailerQuery },
  "POST /api/trailers/:kind/:tmdbId": { id: "fetchTrailer", result: ref(models.TrailerResponse), query: askForTrailerQuery },
  "GET /api/trailers/file/:id": { id: "streamTrailer", file: "video/mp4" },
  "GET /api/settings/connections": { id: "listConnections", result: ref(models.ConnectionsResponse) },
  "PUT /api/settings/connections/:id": { id: "connectWithKey", body: Type.Object({ apiKey: Type.String() }), result: ref(models.ConnectionsResponse) },
  "POST /api/settings/connections/:id/on": { id: "turnOnConnection", result: ref(models.ConnectionsResponse) },
  "DELETE /api/settings/connections/:id": { id: "disconnect", result: ref(models.ConnectionsResponse) },
  "PUT /api/settings/connections/claude/options": { id: "setAiOptions", body: Type.Object({ enabled: Type.Boolean(), monthlyLimitCents: Type.Number() }), result: ref(models.ConnectionsResponse) },
  "POST /api/settings/connections/:id/quiet": { id: "stopSuggestingConnection", result: ref(models.ConnectionsResponse) },
  "POST /api/settings/connections/mdblist/code": { id: "startConnectionCode", result: ref(models.ConnectionCodeResponse) },
  "GET /api/settings/connections/mdblist/code/:codeId": { id: "pollConnectionCode", result: ref(models.ConnectionCodeStatus) },
  "GET /api/apple-tvs": { id: "listAppleTvs", result: ref(models.AppleTvsResponse) },
  "POST /api/apple-tvs/:id/play": { id: "playOnAppleTv", body: Type.Object({ itemId: Type.String() }) },
  "GET /api/settings/home-assistant": { id: "getHomeAssistantSettings", result: ref(models.HomeAssistantSettingsResponse) },
  "PUT /api/settings/home-assistant": { id: "connectHomeAssistant", body: Type.Object({ address: Type.String(), token: Type.String() }), result: ref(models.HomeAssistantSettingsResponse) },
  "GET /api/settings/home-assistant/found": { id: "findHomeAssistants", result: ref(models.FoundHomeAssistantsResponse) },
  "POST /api/settings/home-assistant/sign-in": { id: "startHomeAssistantSignIn", body: Type.Object({ address: Type.String() }), result: ref(models.HomeAssistantSignInResponse), cookieOnly: true },
  "PUT /api/settings/home-assistant/tvs": { id: "chooseAppleTvs", body: Type.Object({ ids: Type.Array(Type.String()) }), result: ref(models.HomeAssistantSettingsResponse) },
  "DELETE /api/settings/home-assistant": { id: "disconnectHomeAssistant", result: ref(models.HomeAssistantSettingsResponse) },
  "GET /api/learn": { id: "getLearn", result: ref(models.LearnResponse) },
  "GET /api/learn/interests": { id: "getInterests", result: ref(models.LearnInterestsResponse) },
  "PUT /api/learn/interests": { id: "saveInterests", body: Type.Object({ text: Type.String() }), result: ref(models.LearnInterestsResponse) },
  "GET /api/learn/subjects/:subjectId": { id: "getSubject", result: ref(models.LearnSubjectResponse) },
  "GET /api/services/:id/icon": { id: "getServiceIcon" },
};

export function registerDeploymentSchemas(app: FastifyInstance): void {
  app.addHook("onRoute", (route) => {
    const description = routes[`${route.method} ${route.url}`];
    if (!description) return;
    const { id, result, body, headers, cookieOnly, query, file } = description;
    const params = [...route.url.matchAll(/:(\w+)/g)].map((match) => [match[1], Type.String()]);
    const schema: FastifySchema = {
      operationId: id,
      tags: ["Churn Home"],
      ...(description.public ? { security: [] } : cookieOnly ? { security: [{ session: [] }] } : {}),
      ...(params.length ? { params: Type.Object(Object.fromEntries(params)) } : {}),
      ...(body ? { body } : {}),
      ...(headers ? { headers } : {}),
      ...(query ? { querystring: query } : {}),
      response: {
        ...(id === "getServiceIcon" ? { 200: fileContent("image/*", "Service logo") }
          : file ? { 200: fileContent(file, "The whole file"), 206: fileContent(file, "The requested range"),
              416: { description: "The requested range is outside the file.", type: "null" } }
          : result ? { 200: result } : { 204: noContent("Done") }),
        default: ref(ErrorResponse),
      },
    };
    route.schema = schema;
  });
}
