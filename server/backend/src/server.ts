import { ensureStateDirectory } from "./playback-database.js";
import { createVpnAlerts } from "./vpn-alerts.js";
import { createReadyAlerts, READY_CHECK_MS } from "./ready-alerts.js";
import { createJellyfinClient, mapJellyfinItem } from "./upstream/jellyfin.js";
import { createVpnClient } from "./upstream/vpn.js";
import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";

import {
  createDownloadTokenStore,
  createLoginThrottle,
  createMemorySessionStore,
  sessionCredential,
} from "./auth.js";
import type { AppConfig } from "./config.js";
import { ApiError, UpstreamError } from "./errors.js";
import { createLibraryScanWatcher } from "./library-scan.js";
import { createReleaseBlacklistStore } from "./release-blacklist.js";
import { createIntroDbCache } from "./introdb-cache.js";
import { createIntroDbService } from "./introdb-warm.js";
import { createDiskShareService } from "./disk-shares.js";
import { createIndexerService } from "./indexers.js";
import { createMediaAttributionStore } from "./media-attribution.js";
import { createMediaCache } from "./media-cache.js";
import { createImageCache } from "./image-cache.js";
import { createPasskeyOriginStore, createPasskeyStore } from "./passkey-store.js";
import { registerPasskeyRoutes } from "./routes/passkeys.js";
import { createReleaseSearchService } from "./release-search.js";
import { createReleaseEventStore } from "./release-events.js";
import { registerModels } from "./schemas/common.js";
import { registerSecurityHeaders } from "./security-headers.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerActivityRoutes } from "./routes/activity.js";
import { registerDiscoverRoutes } from "./routes/discover.js";
import { registerStoryRoutes } from "./routes/stories.js";
import { registerFictionCalendarRoute } from "./routes/fiction.js";
import { registerDiskShareRoutes } from "./routes/disk-share.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerIndexerRoutes } from "./routes/indexers.js";
import { registerLibraryRoutes } from "./routes/library.js";
import { registerMovieRoutes } from "./routes/movies.js";
import { registerPlaybackRoutes } from "./routes/playback.js";
import { registerProfileRoutes } from "./routes/profiles.js";
import { registerRequestRoutes } from "./routes/requests.js";
import { registerRequestedLibraryRoutes } from "./routes/requested.js";
import { registerSearchRoutes } from "./routes/search.js";
import { registerLearnRoutes } from "./routes/learn.js";
import { createConnectionStore } from "./connections.js";
import { createFilmIdeas } from "./film-ideas.js";
import { createClaudeDesk } from "./kept-answers.js";
import { createTitleNotes } from "./title-notes.js";
import { createGuides } from "./guides.js";
import { registerGuideRoutes } from "./routes/guides.js";
import { createStoryStore } from "./stories.js";
import { createSubjects } from "./subjects.js";
import { createRatingsService } from "./ratings.js";
import { registerConnectionRoutes } from "./routes/connections.js";
import { registerTrailerRoutes } from "./routes/trailers.js";
import { createTrailerFiles, type FetchTrailer } from "./trailers.js";
import { registerRatingsRoutes } from "./routes/ratings.js";
import { registerPersonRoutes } from "./routes/person.js";
import { registerRecommendationRoutes } from "./routes/recommendations.js";
import { createFavoriteStore } from "./recommendation-favorites.js";
import { createYourRatingStore } from "./your-ratings.js";
import { householdQuality, registerDownloadQuality } from "./download-quality.js";
import { registerYourRatingRoutes } from "./routes/your-ratings.js";
import { registerIPhoneDownloads } from "./routes/iphone-downloads.js";
import { registerWatchLaterRoutes } from "./routes/watch-later.js";
import { createWatchLaterStore } from "./watch-later.js";
import { createTmdbKeyStore } from "./tmdb-key.js";
import { createHomeAssistantStore } from "./home-assistant.js";
import { registerAppleTvRoutes, type AppleTvOptions } from "./routes/apple-tvs.js";
import { createLearningInterestStore } from "./learning-interests.js";
import { registerServiceRoutes } from "./routes/services.js";
import { registerShowRoutes } from "./routes/shows.js";
import { registerStatsRoutes } from "./routes/stats.js";
import { registerStatusRoutes } from "./routes/status.js";
import { requestLogger } from "./request-log.js";
import { registerVpnRoutes } from "./routes/vpn.js";
import { API_VERSIONS, routeUrlFor, unsupportedVersion } from "./api-version.js";
import { createPairingStore } from "./device-pairing.js";
import { createDeviceInviteStore } from "./device-invites.js";
import { registerPairingRoutes } from "./routes/pairing.js";
import { registerSignInAlertRoutes } from "./routes/sign-in-alerts.js";
import { createSignInAlertSender, createSignInAlertStore } from "./sign-in-alerts.js";
import { createActivityFeed } from "./activity-feed.js";
import { createApnsTokenSigner, createHttp2ApnsSender, type ApnsSender } from "./apns.js";
import {
  createLiveActivityPusher,
  createLiveActivityStore,
  type LiveActivityPusherOptions,
} from "./live-activity-push.js";
import { registerLiveActivityRoutes } from "./routes/live-activity.js";

/** One response, as `BuildServerOptions.onResponse` sees it. */
export interface ServedResponse {
  method: string;
  /** Fastify's route path, with `:params`; undefined when no route matched. */
  route: string | undefined;
  statusCode: number;
  contentType: string;
  payload: unknown;
}

export interface BuildServerOptions {
  inboxStaged?: () => Promise<void>;
  inboxClock?: () => number;
  /** Tests never fetch from YouTube. */
  fetchTrailer?: FetchTrailer;
  /** `true` logs to stdout; tests pass a stream to read what would be logged. */
  logger?: boolean | { write(line: string): void };
  /** Only the deployment entry point starts background VPN checks. */
  monitorVpn?: boolean;
  /**
   * Sees every response before it is sent. Tests use it to check JSON
   * responses against the API contract; production never sets it.
   */
  onResponse?: (response: ServedResponse) => void;
  /** Sees every route as it is registered; tests use it to check the contract covers them. */
  onRoute?: (route: { method: string | string[]; url: string }) => void;
  /** Fakes for Live Activity pushes; tests use them, production never sets them. */
  liveActivity?: {
    /** Replaces the HTTP/2 APNs sender. */
    sender?: ApnsSender;
  } & Partial<Pick<LiveActivityPusherOptions, "activity" | "now" | "setTimer" | "clearTimer" | "intervalMs">>;
  /** Replaces the pauses while a TV wakes; tests use it, production never sets it. */
  appleTvs?: Omit<AppleTvOptions, "store">;
  /**
   * Runs before any route is registered, so the OpenAPI generator and the tests
   * can observe routes. Production never sets it.
   */
  beforeRoutes?: (app: FastifyInstance) => Promise<void> | void;
}

export async function buildServer(
  config: AppConfig,
  options: BuildServerOptions = {},
): Promise<FastifyInstance> {
  // Funnel is the only proxy in front of the app and it connects from loopback,
  // so trust forwarded headers only from there: remote clients cannot spoof
  // request.ip, and request.protocol is https under Funnel. The Mac app's relay
  // passes on what devices send, so there nothing forwarded is trusted.
  const app = Fastify({
    logger: requestLogger(options.logger ?? false),
    trustProxy: config.ignoreForwarded ? false : "loopback",
    // `/api/v1/...` is served by the same routes as `/api/...`.
    rewriteUrl: (request) => routeUrlFor(request.url ?? "/"),
    // Validate requests without rewriting them. Coercion would turn a null
    // season into season 0 and a null position into the start of the film.
    ajv: { customOptions: { coerceTypes: false, useDefaults: false, removeAdditional: false } },
  });
  // Response schemas describe what is sent; they must not change it. Fastify's
  // own serializer drops undeclared fields, turns null into 0 or "", and fails
  // the request when upstream data lacks a required field. Handler types and
  // the tests' response checker hold responses to their schemas instead.
  app.setSerializerCompiler(() => (data) => JSON.stringify(data));
  registerModels(app);
  registerSecurityHeaders(app);
  if (options.onRoute) {
    const onRoute = options.onRoute;
    app.addHook("onRoute", (route) => onRoute({ method: route.method, url: route.url }));
  }
  if (options.onResponse) {
    const onResponse = options.onResponse;
    app.addHook("onSend", async (request, reply, payload) => {
      onResponse({
        method: request.method,
        route: request.routeOptions.url,
        statusCode: reply.statusCode,
        contentType: String(reply.getHeader("content-type") ?? ""),
        payload,
      });
      return payload;
    });
  }
  ensureStateDirectory(config.stateDir);
  const passkeyStore = createPasskeyStore(config.stateDir);
  const passkeyOriginStore = createPasskeyOriginStore(config.stateDir, config.passkeyOrigin);
  const sessionStore = createMemorySessionStore({
    ttlMs: config.sessionTtlMs,
    stateDir: config.stateDir,
    // Old-origin passkeys are kept so a domain switch can be reversed; their
    // sessions stay valid as long as the credential itself still exists.
    passkeyIsValid: (id) => passkeyStore.get(id) !== undefined,
    onWarning: (message) => app.log.warn(message),
  });
  app.decorate("sessionStore", sessionStore);
  const loginThrottle = createLoginThrottle();
  const releaseEvents = createReleaseEventStore();
  const cacheDir = resolveReleaseCacheDir(config.serverDir, (message) =>
    app.log.warn(message),
  );
  const mediaCache = createMediaCache({ cacheDir: path.join(cacheDir, "media") });
  const imageCache = createImageCache({
    cacheDir: path.join(cacheDir, "images"),
    onWarning: (message) => app.log.warn(message),
  });
  const introDb = createIntroDbService({
    config,
    mediaCache,
    cache: createIntroDbCache({ cacheDir: path.join(cacheDir, "introdb") }),
    onWarning: (message) => app.log.warn(message),
  });
  const mediaAttribution = createMediaAttributionStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const diskShares = createDiskShareService({
    config,
    attribution: mediaAttribution,
    profiles: () => sessionStore.listProfiles(),
    onWarning: (message) => app.log.warn(message),
  });
  const favorites = createFavoriteStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const watchLater = createWatchLaterStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const yourRatings = createYourRatingStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const tmdbKey = createTmdbKeyStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const homeAssistant = createHomeAssistantStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const connections = createConnectionStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const ratings = createRatingsService({
    connections,
    timeoutMs: config.requestTimeoutMs * 4,
    ...(config.mdblistClientId ? { mdblistClientId: config.mdblistClientId } : {}),
    onWarning: (message) => app.log.warn(message),
  });
  const desk = createClaudeDesk({ connections, onWarning: (message) => app.log.warn(message) });
  const ideas = createFilmIdeas({
    stateDir: config.stateDir,
    desk,
    onWarning: (message) => app.log.warn(message),
  });
  const notes = createTitleNotes({
    stateDir: config.stateDir,
    desk,
    timeoutMs: config.requestTimeoutMs * 4,
    onWarning: (message) => app.log.warn(message),
  });
  const guides = createGuides({
    stateDir: config.stateDir,
    desk,
    timeoutMs: config.requestTimeoutMs * 4,
    onWarning: (message) => app.log.warn(message),
  });
  const stories = createStoryStore({
    directory: config.storiesDir,
    onWarning: (message) => app.log.warn(message),
  });
  const subjects = createSubjects({ file: config.subjectsFile, onWarning: (message) => app.log.warn(message) });
  const learningInterests = createLearningInterestStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const quality = householdQuality(config.stateDir, (message) => app.log.warn(message));
  const releaseBlacklist = createReleaseBlacklistStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const releaseSearch = createReleaseSearchService(config, mediaCache, {
    downloadQuality: quality.read,
    cacheDir: path.join(cacheDir, "prowlarr"),
    blacklist: releaseBlacklist,
  });
  const indexers = createIndexerService(config, {
    onChanged: () => releaseSearch.markIndexersChanged(),
  });
  const libraryScan = createLibraryScanWatcher(config, {
    log: (message) => app.log.info(message),
    onWarning: (message) => app.log.warn(message),
    onRejected: (rejection) => {
      void releaseBlacklist.record(rejection);
      releaseEvents.recordBlocked({
        name: rejection.name,
        executable: rejection.executable,
        ...(rejection.ownerTag ? { ownerTag: rejection.ownerTag } : {}),
      });
    },
  });
  libraryScan.start();

  const activityFeed = createActivityFeed(config);
  const liveActivityStore = createLiveActivityStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  // One APNs connection for Live Activity updates and sign-in alerts.
  const apns = (() => {
    if (!config.apns) return undefined;
    const fakes: NonNullable<BuildServerOptions["liveActivity"]> = options.liveActivity ?? {};
    const signer = createApnsTokenSigner(config.apns, fakes.now ? { now: fakes.now } : {});
    return { signer, sender: fakes.sender ?? createHttp2ApnsSender(signer) };
  })();
  const apnsSender: ApnsSender | undefined = apns?.sender;
  const liveActivityPusher = (() => {
    if (!apns) return undefined;
    const fakes: NonNullable<BuildServerOptions["liveActivity"]> = options.liveActivity ?? {};
    const { signer, sender } = apns;
    return createLiveActivityPusher({
      store: liveActivityStore,
      activity: fakes.activity ?? (() => activityFeed.get()),
      sender,
      ...(fakes.now ? { now: fakes.now } : {}),
      ...(fakes.setTimer ? { setTimer: fakes.setTimer } : {}),
      ...(fakes.clearTimer ? { clearTimer: fakes.clearTimer } : {}),
      ...(fakes.intervalMs ? { intervalMs: fakes.intervalMs } : {}),
      isDeviceActive: (deviceId) => sessionStore.listDevices().some((device) => device.deviceId === deviceId),
      onProviderTokenRejected: () => signer.reset(),
      log: { info: (message) => app.log.info(message), warn: (message) => app.log.warn(message) },
    });
  })();
  app.decorate("liveActivityPusher", liveActivityPusher);
  const signInAlertStore = createSignInAlertStore({
    guardRestarts: true,
    onRecoveryRequired: message => app.log.error(message),
    oldestPairing: () => sessionStore.listDevices()[0]?.createdAt ?? Infinity,
    ownerOf: id => sessionStore.getByDevice(id)?.user.id,
    pairedAt: id => sessionStore.getByDevice(id)?.createdAt,
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  const signInAlerts = apns
    ? createSignInAlertSender({
        store: signInAlertStore,
        sender: apns.sender,
        approver: (deviceId) =>
          sessionStore
            .listDevices()
            .find((device) => device.deviceId === deviceId && (device.deviceKind === "phone" || device.deviceKind === "computer"))
            ?.user,
        onProviderTokenRejected: () => apns.signer.reset(),
        log: { info: (message) => app.log.info(message), warn: (message) => app.log.warn(message) },
      })
    : undefined;
  const readyAlerts = apns
    ? createReadyAlerts({
        stateDir: config.stateDir,
        store: signInAlertStore,
        sender: apns.sender,
        sessionOwners: () => sessionStore.sessionOwners(),
        devices: () => sessionStore.listDevices().map((device) => ({
          deviceId: device.deviceId,
          userId: device.user.id,
          accessToken: device.accessToken,
          ...(device.deviceKind ? { deviceKind: device.deviceKind } : {}),
        })),
        activity: options.liveActivity?.activity ?? (() => activityFeed.get()),
        library: async (device) => {
          const client = createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs, device.accessToken, {
            deviceId: device.deviceId,
          });
          return (await client.listLibrary(device.userId)).map(mapJellyfinItem).filter((item) => item !== null);
        },
        onProviderTokenRejected: () => apns.signer.reset(),
        ...(options.liveActivity?.now ? { now: options.liveActivity.now } : {}),
        log: { info: (message) => app.log.info(message), warn: (message) => app.log.warn(message) },
      })
    : undefined;
  app.decorate("readyAlerts", readyAlerts);
  if (readyAlerts) {
    const look = () => void readyAlerts.check().catch((error: Error) => app.log.error(`ready alerts: ${error.message}`));
    const interval = setInterval(look, READY_CHECK_MS);
    interval.unref();
    app.addHook("onClose", async () => { clearInterval(interval); });
  }
  // Registrations saved before a restart pick up where they left off.
  liveActivityPusher?.wake();
  if (options.monitorVpn && apns) {
    const monitor = createVpnAlerts({
      stateDir: config.stateDir,
      store: signInAlertStore,
      sender: apns.sender,
      probe: createVpnClient(config.vpn).getStatus,
      deviceKind: (id) => sessionStore.listDevices().find((device) => device.deviceId === id)?.deviceKind,
      now: Date.now,
      resetSigner: () => apns.signer.reset(),
      log: (message) => app.log.info(message),
    });
    const check = () => void monitor.check().catch(() => app.log.error("VPN alerts: monitor failed"));
    const interval = setInterval(check, 120_000);
    interval.unref();
    app.addHook("onReady", async () => { check(); });
    app.addHook("onClose", async () => { clearInterval(interval); });
  }

  app.addHook("onClose", async () => {
    liveActivityPusher?.stop();
    apnsSender?.close();
    libraryScan.stop();
    await sessionStore.close();
    signInAlertStore.close();
  });

  app.setErrorHandler<FastifyError>((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply
        .code(error.statusCode)
        .send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof UpstreamError) {
      return reply
        .code(502)
        .send({ error: { code: "upstream_error", message: error.message } });
    }
    const status = error.statusCode ?? 500;
    if (error.validation || (status >= 400 && status < 500)) {
      // The request never reached its handler: it did not match the route's
      // schema, or Fastify could not read the body.
      const readable = error.validation || error.code?.startsWith("FST_");
      return reply
        .code(error.validation ? 400 : status)
        .header("cache-control", "no-store")
        .send({
          error: {
            code: "invalid_request",
            message: readable ? error.message : "The request could not be read",
          },
        });
    }
    request.log.error({ err: error }, "request failed");
    return reply
      .code(500)
      .send({ error: { code: "internal_error", message: "Internal server error" } });
  });

  await app.register(cookie);

  const isPublicApi = (method: string, pathname: string): boolean => {
    if (method === "GET" && pathname === "/api/health") {
      return true;
    }
    if (method === "GET" && pathname === "/api/meta") {
      return true;
    }
    // A device that isn't paired yet starts pairing and polls with its own token.
    if (method === "POST" && pathname === "/api/tv/pair/start") {
      return true;
    }
    if (method === "GET" && /^\/api\/tv\/pair\/[^/]+(\/preview)?$/.test(pathname)) {
      return true;
    }
    // Or signs itself in with a pass someone signed in gave it.
    if (method === "POST" && /^\/api\/tv\/pair\/[^/]+\/use-invite$/.test(pathname)) {
      return true;
    }
    if (method === "POST" && pathname === "/api/auth/login") {
      return true;
    }
    if (method === "POST" && pathname === "/api/auth/logout") {
      return true;
    }
    if (method === "GET" && pathname === "/api/auth/session") {
      return true;
    }
    if (method === "GET" && pathname === "/api/auth/passkeys/available") {
      return true;
    }
    if (method === "POST" && (
      pathname === "/api/auth/passkeys/authenticate/options" ||
      pathname === "/api/auth/passkeys/authenticate/verify" ||
      pathname === "/api/auth/passkeys/register/options" ||
      pathname === "/api/auth/passkeys/register/verify" ||
      pathname === "/api/auth/passkeys/register/cancel"
    )) {
      return true;
    }
    if (method === "GET" && pathname === "/api/auth/profiles") {
      return true;
    }
    if (method === "POST" && pathname === "/api/auth/profile-login") {
      return true;
    }
    return false;
  };
  app.decorateRequest("auth", null);
  const downloadTokens = createDownloadTokenStore();
  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0] ?? request.url;
    if (!pathname.startsWith("/api/")) {
      return;
    }

    if (
      request.method !== "GET" &&
      request.method !== "HEAD" &&
      request.method !== "OPTIONS" &&
      isCrossOriginRequest(request)
    ) {
      reply.header("cache-control", "no-store");
      return reply.code(403).send({
        error: { code: "cross_origin_request", message: "Cross-origin request rejected" },
      });
    }

    // The Mac can be VPN-only and never make a ready claim. Include the
    // renewal hint on startup checks, only for an authenticated device.
    if (signInAlerts && request.method === "GET" &&
        (pathname === "/api/meta" || pathname === "/api/auth/session")) {
      const credential = sessionCredential(request);
      const device = credential && sessionStore.get(credential.value);
      if (device?.kind === "device" && (device.deviceKind === "computer" || device.deviceKind === "phone") &&
          !signInAlertStore.get(device.deviceId)) reply.header("churn-registration-required","true");
    }
    if (isPublicApi(request.method, pathname)) {
      return;
    }

    let credential = sessionCredential(request);
    if (
      !credential &&
      (request.method === "GET" || request.method === "HEAD") &&
      /^\/api\/playback\/items\/[^/]+\/hls\.m3u8$/.test(pathname)
    ) {
      const dl = new URL(request.url, "http://localhost").searchParams.get("dl");
      const sessionToken = dl ? downloadTokens.resolve(dl) : undefined;
      if (sessionToken) credential = { value: sessionToken, via: "cookie" };
    }
    const record = credential ? sessionStore.get(credential.value) : undefined;
    if (!record || !credential) {
      reply.header("cache-control", "no-store");
      // A device whose token was revoked or expired needs pairing again, not a password.
      return reply.code(401).send({
        error:
          credential?.via === "bearer"
            ? { code: "device_not_paired", message: "This device isn't paired any more. Pair it again." }
            : { code: "unauthenticated", message: "Sign in to continue" },
      });
    }
    const cookieValue = credential.value;
    request.auth = {
      user: record.user,
      accessToken: record.accessToken,
      sessionId: cookieValue,
      deviceId: record.deviceId,
      kind: record.kind,
      ...(record.deviceKind !== undefined ? { deviceKind: record.deviceKind } : {}),
      profileId: record.profileId,
      destroySession: () => sessionStore.destroy(cookieValue),
    };
  });

  await options.beforeRoutes?.(app);

  registerHealthRoutes(app, {
    liveActivityPush: liveActivityPusher !== undefined,
    signInAlerts: signInAlerts !== undefined,
    appLink: config.appLink,
  });
  registerAuthRoutes(app, config, { store: sessionStore, throttle: loginThrottle });
  const passkeys = registerPasskeyRoutes(app, config, passkeyStore, passkeyOriginStore, sessionStore, loginThrottle);
  const deviceInvites = createDeviceInviteStore({
    stateDir: config.stateDir,
    onWarning: (message) => app.log.warn(message),
  });
  registerProfileRoutes(app, config, {
    store: sessionStore,
    invites: deviceInvites,
    revokePasskeys: passkeys.revokeForUser,
    diskShares,
  });
  registerDiskShareRoutes(app, { service: diskShares, sessions: sessionStore });
  registerIndexerRoutes(app, indexers);
  registerStatusRoutes(app, config);
  registerStatsRoutes(app, config);
  registerVpnRoutes(app, config);
  registerLibraryRoutes(app, config, releaseSearch, mediaAttribution, imageCache);
  registerPlaybackRoutes(app, config, introDb, downloadTokens);
  registerRequestedLibraryRoutes(app, config, mediaCache, releaseSearch, mediaAttribution);
  registerMovieRoutes(app, config, releaseSearch, diskShares, mediaAttribution, releaseBlacklist);
  registerSearchRoutes(app, config, { tmdbKey, stories, guides, connections, subjects }, imageCache);
  registerRecommendationRoutes(app, config, favorites, yourRatings);
  registerYourRatingRoutes(app, yourRatings);
  registerDownloadQuality(app, config, quality);
  registerIPhoneDownloads(app, sessionStore, config.stateDir, options.inboxClock, options.inboxStaged);
  registerWatchLaterRoutes(app, config, watchLater);
  registerPersonRoutes(app, config, tmdbKey, stories);
  registerRatingsRoutes(app, config, { ratings, ideas, notes, connections });
  registerTrailerRoutes(app, config, {
    connections,
    tmdbKey,
    files: createTrailerFiles({
      dir: path.join(cacheDir, "trailers"),
      ...(options.fetchTrailer ? { fetch: options.fetchTrailer } : {}),
      onWarning: (message) => app.log.warn(message),
    }),
  });
  registerConnectionRoutes(app, config, { connections, tmdbKey, homeAssistant, ratings, desk });
  registerLearnRoutes(app, config, tmdbKey, learningInterests);
  registerAppleTvRoutes(app, config, { store: homeAssistant, ...options.appleTvs });
  registerDiscoverRoutes(app, config);
  registerFictionCalendarRoute(app, config);
  registerStoryRoutes(app, config, stories);
  registerGuideRoutes(app, config, { guides, connections, stories, subjects });
  registerRequestRoutes(app, config, mediaCache, releaseSearch, mediaAttribution);
  registerActivityRoutes(app, config, releaseEvents, activityFeed);
  registerShowRoutes(app, config, releaseSearch, introDb, diskShares, mediaAttribution, releaseBlacklist);
  registerServiceRoutes(app, config);
  registerPairingRoutes(app, config, {
    store: sessionStore,
    pairings: createPairingStore(),
    invites: deviceInvites,
    // Tell signed-in phones, without holding up the device that asked.
    onWaiting: signInAlerts ? (pairing) => void signInAlerts.deviceWaiting(pairing) : undefined,
  });
  registerSignInAlertRoutes(app, { store: signInAlertStore, sender: signInAlerts, ready: readyAlerts });
  registerLiveActivityRoutes(app, {
    store: liveActivityStore,
    pusher: liveActivityPusher,
    ...(options.liveActivity?.now ? { now: options.liveActivity.now } : {}),
  });

  const hasFrontend = existsSync(path.join(config.frontendDist, "index.html"));
  if (hasFrontend) {
    await app.register(fastifyStatic, {
      root: config.frontendDist,
      preCompressed: true,
      cacheControl: false,
      setHeaders(res, filePath) {
        res.setHeader(
          "cache-control",
          filePath.includes(`${path.sep}assets${path.sep}`)
            ? "public, max-age=31536000, immutable"
            : "public, max-age=0",
        );
      },
    });
  } else {
    app.log.warn(`frontend build not found at ${config.frontendDist}; run npm run build`);
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/") || request.url === "/api") {
      const version = unsupportedVersion(request.originalUrl);
      if (version !== undefined) {
        return reply.code(404).send({
          error: {
            code: "unsupported_api_version",
            message: `This server doesn't serve API version ${version}. It serves ${API_VERSIONS.map((v) => `v${v}`).join(", ")}; see GET /api/meta.`,
          },
        });
      }
      return reply
        .code(404)
        .send({ error: { code: "not_found", message: "API route not found" } });
    }
    if (!hasFrontend) {
      return reply.code(503).send({
        error: {
          code: "frontend_not_built",
          message: "Frontend not built. Run npm run build in server/.",
        },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return reply
        .code(404)
        .send({ error: { code: "not_found", message: "Not found" } });
    }
    return reply.sendFile("index.html");
  });

  return app;
}

/**
 * `server/cache` belongs to the Jellyfin container and can be root-owned on an
 * installed stack. Prefer it, then the `.churn-cache` volume, and only then a
 * temporary directory — which loses the cache on every restart, so say so.
 */
function resolveReleaseCacheDir(
  serverDir: string,
  warn: (message: string) => void,
): string {
  const persistent = [
    path.join(serverDir, "cache", "releases"),
    path.join(serverDir, ".churn-cache", "releases"),
  ];
  for (const directory of persistent) {
    try {
      mkdirSync(directory, { recursive: true });
      accessSync(directory, constants.W_OK);
      return directory;
    } catch {
      // Try the next writable location.
    }
  }

  const fallback = path.join(tmpdir(), "churn-releases");
  try {
    mkdirSync(fallback, { recursive: true });
  } catch {
    // Reported by the callers that fail to write into it.
  }
  warn(
    `release cache: none of ${persistent.join(", ")} is writable; using ${fallback}, which does not survive a restart (cached IntroDB segments, series metadata and release searches are lost)`,
  );
  return fallback;
}

function isCrossOriginRequest(request: {
  headers: {
    origin?: string;
    "sec-fetch-site"?: string;
    host?: string;
    "x-forwarded-host"?: string;
    forwarded?: string;
  };
}): boolean {
  const origin = request.headers.origin;
  if (origin) {
    try {
      return !requestHosts(request).includes(new URL(origin).host);
    } catch {
      return true;
    }
  }
  const fetchSite = request.headers["sec-fetch-site"];
  return typeof fetchSite === "string" && fetchSite !== "same-origin" && fetchSite !== "none";
}

/** Hosts the browser may have used, including the reverse-proxy public host. */
function requestHosts(request: {
  headers: { host?: string; "x-forwarded-host"?: string; forwarded?: string };
}): string[] {
  const hosts = new Set<string>();
  const add = (value: string | undefined) => {
    const host = value?.split(",")[0]?.trim();
    if (host) {
      hosts.add(host);
    }
  };
  if (request.headers.host) {
    add(request.headers.host);
  }
  if (typeof request.headers["x-forwarded-host"] === "string") {
    add(request.headers["x-forwarded-host"]);
  }
  const forwarded = request.headers.forwarded;
  if (typeof forwarded === "string") {
    const match = forwarded.match(/(?:^|;)\s*host="?([^";,]+)"?/i);
    if (match?.[1]) {
      add(match[1]);
    }
  }
  return [...hosts];
}
