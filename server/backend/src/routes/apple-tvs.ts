import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import {
  findHomeAssistants,
  type FindHomeAssistants,
  type FoundHomeAssistant,
} from "../home-assistant-discovery.js";
import { requireAdmin, requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import { ApiError, UpstreamError, isUnauthorized } from "../errors.js";
import {
  parseHomeAssistantAddress,
  type HomeAssistantRecord,
  type HomeAssistantStore,
} from "../home-assistant.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import type {
  AppleTvsResponse,
  FoundHomeAssistantsResponse,
  HomeAssistantSettingsResponse,
  HomeAssistantSignInResponse,
} from "../types.js";
import {
  finishSignIn,
  renew,
  revoke,
  signInPage,
  type AccessToken,
  type HomeAssistantSignIn,
} from "../upstream/home-assistant-sign-in.js";
import {
  HomeAssistantError,
  listTvs,
  openOnTv,
  type HomeAssistantConnection,
} from "../upstream/home-assistant.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";

const ITEM_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const MAX_TVS = 20;
/** How long someone gets on Home Assistant's sign-in page. */
const SIGN_IN_MS = 10 * 60_000;
const MAX_SIGN_INS = 20;
/** Home Assistant forgets a sign-in unused for 90 days. */
const RENEW_EVERY_MS = 24 * 3_600_000;

export interface AppleTvOptions {
  store: HomeAssistantStore;
  /** For tests. */
  wait?: (ms: number) => Promise<void>;
  find?: FindHomeAssistants;
  now?: () => number;
  renewEveryMs?: number;
}

/** Someone who went to Home Assistant's sign-in page and hasn't come back. */
interface PendingSignIn {
  sessionId: string;
  address: string;
  clientId: string;
  verifier?: string;
  expires: number;
}

/** Shown in Settings after coming back; the wording is there. */
type SignInOutcome = "connected" | "expired" | "refused" | "unreachable" | "failed";

/**
 * Opening churn's Apple TV app at a title through the household's Home
 * Assistant: something an iPhone can't do itself. Off until an administrator
 * connects one and chooses TVs.
 */
export function registerAppleTvRoutes(app: FastifyInstance, config: AppConfig, options: AppleTvOptions): void {
  const { store } = options;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const find = options.find ?? findHomeAssistants;
  const now = options.now ?? Date.now;
  const timeoutMs = config.requestTimeoutMs * 4;

  /** The current pass for the sign-in churn keeps, until just before it ends. */
  let access: { for: string; token: string; expires: number } | null = null;
  /** A sign-in Home Assistant has ended. Asking again would count as a failed login there. */
  let ended: string | null = null;
  const keep = (signIn: HomeAssistantSignIn, { token, seconds }: AccessToken) => {
    access = { for: signIn.refreshToken, token, expires: now() + (seconds - 60) * 1000 };
    return token;
  };

  async function tokenFor({ address, credential }: Pick<HomeAssistantRecord, "address" | "credential">): Promise<string> {
    if ("token" in credential) return credential.token;
    if (access?.for === credential.refreshToken && access.expires > now()) return access.token;
    if (ended === credential.refreshToken) {
      throw new HomeAssistantError("signed_out", "Home Assistant ended churn's sign-in");
    }
    try {
      return keep(credential, await renew(address, credential, timeoutMs));
    } catch (error) {
      if (error instanceof HomeAssistantError && error.kind === "signed_out") ended = credential.refreshToken;
      throw error;
    }
  }

  /** Does something with Home Assistant, signed in as churn. */
  async function using<T>(
    record: Pick<HomeAssistantRecord, "address" | "credential">,
    work: (ha: HomeAssistantConnection) => Promise<T>,
  ): Promise<T> {
    try {
      return await work({ address: record.address, token: await tokenFor(record), timeoutMs });
    } catch (error) {
      if (error instanceof HomeAssistantError && error.kind === "invalid_token" && !("token" in record.credential)) {
        access = null;
        throw new HomeAssistantError("signed_out", error.message);
      }
      throw error;
    }
  }

  /** Forgets a sign-in churn no longer needs, there as well. */
  async function letGo(record: Pick<HomeAssistantRecord, "address" | "credential"> | null): Promise<void> {
    if (record && "refreshToken" in record.credential) await revoke(record.address, record.credential, timeoutMs);
  }

  // Used or not, so a sign-in for a TV nobody plays on doesn't lapse.
  const renewal = setInterval(() => {
    const record = store.get();
    if (!record || !("refreshToken" in record.credential)) return;
    access = null;
    tokenFor(record).catch(() => app.log.warn("Could not renew the Home Assistant sign-in"));
  }, options.renewEveryMs ?? RENEW_EVERY_MS);
  renewal.unref();
  app.addHook("onClose", async () => clearInterval(renewal));

  app.get("/api/apple-tvs", async (request, reply): Promise<AppleTvsResponse> => {
    reply.header("cache-control", "no-store");
    requireAuth(request);
    return { tvs: store.get()?.tvs ?? [] };
  });

  app.post<{ Params: { id: string }; Body: { itemId?: unknown } }>(
    "/api/apple-tvs/:id/play",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const auth = requireAuth(request);
      const record = store.get();
      const tv = record?.tvs.find((candidate) => candidate.id === request.params.id);
      if (!record || !tv) {
        throw new ApiError(404, "tv_not_found", "That TV isn't set up in Churn's settings any more");
      }
      const itemId = request.body?.itemId;
      // It becomes part of a link, so nothing but an id.
      if (typeof itemId !== "string" || !ITEM_ID_PATTERN.test(itemId)) {
        throw new ApiError(400, "invalid_item", "itemId must be a library item's id");
      }
      const jellyfin = createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs, auth.accessToken, {
        deviceId: auth.deviceId,
      });
      let type: string | undefined;
      try {
        type = (await jellyfin.getItem(itemId, auth.user.id)).Type;
      } catch (error) {
        if (isUnauthorized(error)) {
          auth.destroySession();
          throw new ApiError(401, "session_expired", "Your Jellyfin session expired. Sign in again.");
        }
        if (error instanceof UpstreamError && (error.status === 400 || error.status === 404)) {
          throw new ApiError(404, "item_not_found", "Item not found");
        }
        throw new ApiError(502, "jellyfin_unreachable", "Could not reach Jellyfin. Try again.");
      }
      if (type !== "Movie" && type !== "Episode") {
        throw new ApiError(400, "invalid_item", "Only a movie or an episode can be played");
      }
      try {
        await using(record, (ha) => openOnTv(ha, tv.id, `churn://play/${itemId}`, wait));
      } catch (error) {
        throw playError(error, tv.name);
      }
      return reply.code(204).send();
    },
  );

  app.get("/api/settings/home-assistant", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    return settings();
  });

  app.put<{ Body: { address?: unknown; token?: unknown } }>("/api/settings/home-assistant", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAdmin(request);
    const address = parseHomeAssistantAddress(typeof request.body?.address === "string" ? request.body.address : "");
    if (!address) throw invalidAddress();
    // Always asked for with the address, so changing the address can never
    // send a saved token somewhere else.
    const token = typeof request.body?.token === "string" ? request.body.token.trim() : "";
    if (!token || token.length > 2048 || !/^[\x21-\x7e]+$/.test(token)) {
      throw new ApiError(400, "invalid_token", "Paste a long-lived access token from Home Assistant");
    }
    try {
      await listTvs({ address, token, timeoutMs });
    } catch (error) {
      throw setupError(error);
    }
    const before = store.get();
    await store.connect(address, { token }, auth.user.name);
    await letGo(before);
    return settings();
  });

  let search: Promise<FoundHomeAssistant[]> | null = null;
  app.get("/api/settings/home-assistant/found", async (request, reply): Promise<FoundHomeAssistantsResponse> => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    search ??= find().finally(() => { search = null; });
    return { found: await search };
  });

  const pending = new Map<string, PendingSignIn>();

  app.post<{ Body: { address?: unknown } }>(
    "/api/settings/home-assistant/sign-in",
    async (request, reply): Promise<HomeAssistantSignInResponse> => {
      reply.header("cache-control", "no-store");
      const auth = requireAdmin(request);
      const address = parseHomeAssistantAddress(typeof request.body?.address === "string" ? request.body.address : "");
      if (!address) throw invalidAddress();
      // The address this browser has for churn, which is where Home Assistant
      // sends it back. The cross-origin check has compared it with the host.
      const origin = parseHomeAssistantAddress(request.headers.origin ?? "");
      if (!origin) throw new ApiError(400, "browser_required", "Connect Home Assistant from a browser");
      const clientId = `${origin}/`;
      let page;
      try {
        page = await signInPage(address, clientId, timeoutMs);
      } catch (error) {
        throw setupError(error);
      }
      for (const [state, signIn] of pending) if (signIn.expires <= now()) pending.delete(state);
      if (pending.size >= MAX_SIGN_INS) pending.delete(pending.keys().next().value!);
      pending.set(page.state, {
        sessionId: auth.sessionId,
        address,
        clientId,
        ...(page.verifier ? { verifier: page.verifier } : {}),
        expires: now() + SIGN_IN_MS,
      });
      return { url: page.url };
    },
  );

  // Where Home Assistant sends the browser after signing in.
  app.get<{ Querystring: { code?: string; state?: string } }>("/api/settings/home-assistant/callback", {
    schema: {
      operationId: "finishHomeAssistantSignIn",
      tags: ["Churn Home"],
      summary: "Finish signing in to Home Assistant and return to Settings",
      security: [{ session: [] }],
      querystring: Type.Object({ code: Type.Optional(Type.String()), state: Type.Optional(Type.String()) }),
      response: {
        302: {
          description: "Back to churn's settings, which say how it went.",
          type: "null",
          headers: { location: { type: "string" } },
        },
        default: ref(ErrorResponse),
      },
    },
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAdmin(request);
    const { code = "", state = "" } = request.query;
    const signIn = pending.get(state);
    // Only for the browser that asked, and only once.
    const mine = signIn?.sessionId === auth.sessionId && signIn.expires > now() ? signIn : null;
    if (mine) pending.delete(state);
    const outcome = mine && code ? await finish(mine, code, auth.user.name) : "expired";
    return reply.redirect(`/#/settings?home-assistant=${outcome}`, 302);
  });

  async function finish(
    { address, clientId, verifier }: PendingSignIn,
    code: string,
    name: string,
  ): Promise<SignInOutcome> {
    let made: { address: string; credential: HomeAssistantSignIn } | null = null;
    try {
      const { signIn, access: first } = await finishSignIn(address, clientId, code, verifier, timeoutMs);
      made = { address, credential: signIn };
      await listTvs({ address, token: first.token, timeoutMs });
      const before = store.get();
      await store.connect(address, signIn, name);
      keep(signIn, first);
      await letGo(before);
      return "connected";
    } catch (error) {
      await letGo(made);
      if (!(error instanceof HomeAssistantError)) throw error;
      if (error.kind === "unreachable") return "unreachable";
      return error.kind === "signed_out" || error.kind === "invalid_token" ? "refused" : "failed";
    }
  }

  app.put<{ Body: { ids?: unknown } }>("/api/settings/home-assistant/tvs", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    const record = store.get();
    if (!record) throw new ApiError(409, "not_connected", "Connect Home Assistant first");
    const ids = request.body?.ids;
    if (!Array.isArray(ids) || ids.length > MAX_TVS || !ids.every((id): id is string => typeof id === "string")) {
      throw new ApiError(400, "invalid_tvs", "ids must be a list of TVs");
    }
    const known = new Map(record.tvs.map((tv) => [tv.id, tv]));
    // Turning TVs off works even while Home Assistant is down.
    if (ids.some((id) => !known.has(id))) {
      try {
        for (const tv of await using(record, listTvs)) known.set(tv.id, tv);
      } catch (error) {
        throw setupError(error);
      }
    }
    const chosen = [...new Set(ids)].map((id) => known.get(id));
    if (!chosen.every((tv) => tv !== undefined)) {
      throw new ApiError(400, "invalid_tvs", "Home Assistant doesn't have one of those TVs");
    }
    await store.chooseTvs(chosen);
    return settings();
  });

  app.delete("/api/settings/home-assistant", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    const before = store.get();
    await store.clear();
    await letGo(before);
    return settings();
  });

  async function settings(): Promise<HomeAssistantSettingsResponse> {
    const record = store.get();
    if (!record) return { configured: false, tvs: [] };
    const chosen = new Map(record.tvs.map((tv) => [tv.id, tv]));
    const about = {
      configured: true,
      address: record.address,
      ...(record.addedAt ? { addedAt: record.addedAt } : {}),
      ...(record.addedBy ? { addedBy: record.addedBy } : {}),
    };
    try {
      const found = await using(record, listTvs);
      const ids = new Set(found.map((tv) => tv.id));
      // One that has gone from Home Assistant stays listed, so it can be turned off.
      const tvs = [...found, ...record.tvs.filter((tv) => !ids.has(tv.id))];
      return { ...about, tvs: tvs.map((tv) => ({ ...tv, chosen: chosen.has(tv.id) })) };
    } catch (error) {
      return {
        ...about,
        problem: setupError(error).message,
        tvs: record.tvs.map((tv) => ({ ...tv, chosen: true })),
      };
    }
  }
}

function invalidAddress(): ApiError {
  return new ApiError(400, "invalid_address", "Enter Home Assistant's address, such as http://homeassistant.local:8123");
}

function setupError(error: unknown): ApiError {
  if (error instanceof HomeAssistantError) {
    switch (error.kind) {
      case "invalid_token":
        return new ApiError(400, "invalid_token", "Home Assistant did not accept that token");
      case "signed_out":
        return new ApiError(502, "home_assistant_token", "Home Assistant ended Churn's sign-in. Connect it again");
      case "unreachable":
        return new ApiError(502, "home_assistant_unreachable", "Could not reach Home Assistant at that address");
      default:
        return new ApiError(502, "home_assistant_error", error.message);
    }
  }
  throw error;
}

/** Shown on the iPhone, to whoever pressed the button. */
function playError(error: unknown, tv: string): ApiError {
  if (error instanceof HomeAssistantError) {
    switch (error.kind) {
      case "tv_missing":
      case "tv_unavailable":
        return new ApiError(502, "tv_unavailable", `Home Assistant can't reach ${tv} right now`);
      case "tv_asleep":
        return new ApiError(502, "tv_asleep", `${tv} didn't wake up. Turn it on, then try again`);
      case "invalid_token":
      case "signed_out":
        return new ApiError(502, "home_assistant_token", "Home Assistant needs connecting again in Churn's settings");
      case "unreachable":
        return new ApiError(502, "home_assistant_unreachable", "Churn couldn't reach Home Assistant");
      case "http":
        return new ApiError(502, "home_assistant_error", `Home Assistant couldn't open Churn on ${tv}`);
    }
  }
  throw error;
}
