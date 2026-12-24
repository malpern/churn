import type { FastifyInstance } from "fastify";

import { requireAdmin, requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import { ApiError, UpstreamError, isUnauthorized } from "../errors.js";
import {
  parseHomeAssistantAddress,
  type HomeAssistantRecord,
  type HomeAssistantStore,
} from "../home-assistant.js";
import type { AppleTvsResponse, HomeAssistantSettingsResponse } from "../types.js";
import {
  HomeAssistantError,
  listTvs,
  openOnTv,
  type HomeAssistantConnection,
} from "../upstream/home-assistant.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";

const ITEM_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const MAX_TVS = 20;

export interface AppleTvOptions {
  store: HomeAssistantStore;
  /** For tests. */
  wait?: (ms: number) => Promise<void>;
}

/**
 * Opening churn's Apple TV app at a title through the household's Home
 * Assistant: something an iPhone can't do itself. Off until an administrator
 * connects one and chooses TVs.
 */
export function registerAppleTvRoutes(app: FastifyInstance, config: AppConfig, options: AppleTvOptions): void {
  const { store } = options;
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const connection = ({ address, token }: Pick<HomeAssistantRecord, "address" | "token">): HomeAssistantConnection => ({
    address,
    token,
    timeoutMs: config.requestTimeoutMs * 4,
  });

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
        await openOnTv(connection(record), tv.id, `churn://play/${itemId}`, wait);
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
    if (!address) {
      throw new ApiError(400, "invalid_address", "Enter Home Assistant's address, such as http://homeassistant.local:8123");
    }
    // Always asked for with the address, so changing the address can never
    // send a saved token somewhere else.
    const token = typeof request.body?.token === "string" ? request.body.token.trim() : "";
    if (!token || token.length > 2048 || !/^[\x21-\x7e]+$/.test(token)) {
      throw new ApiError(400, "invalid_token", "Paste a long-lived access token from Home Assistant");
    }
    try {
      await listTvs(connection({ address, token }));
    } catch (error) {
      throw setupError(error);
    }
    await store.connect(address, token, auth.user.name);
    return settings();
  });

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
        for (const tv of await listTvs(connection(record))) known.set(tv.id, tv);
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
    await store.clear();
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
      const found = await listTvs(connection(record));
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

function setupError(error: unknown): ApiError {
  if (error instanceof HomeAssistantError) {
    switch (error.kind) {
      case "invalid_token":
        return new ApiError(400, "invalid_token", "Home Assistant did not accept that token");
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
        return new ApiError(502, "home_assistant_token", "Home Assistant needs connecting again in Churn's settings");
      case "unreachable":
        return new ApiError(502, "home_assistant_unreachable", "Churn couldn't reach Home Assistant");
      case "http":
        return new ApiError(502, "home_assistant_error", `Home Assistant couldn't open Churn on ${tv}`);
    }
  }
  throw error;
}
