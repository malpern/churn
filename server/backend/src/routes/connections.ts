import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireAuth, type AuthContext } from "../auth.js";
import type { AppConfig } from "../config.js";
import { MAX_MONTHLY_LIMIT_CENTS, MICROS, type ConnectionStore } from "../connections.js";
import { ApiError } from "../errors.js";
import type { ClaudeDesk } from "../kept-answers.js";
import type { HomeAssistantStore } from "../home-assistant.js";
import { someoneHasWatched } from "../household-watched.js";
import type { RatingsService } from "../ratings.js";
import type { TmdbKeyStore } from "../tmdb-key.js";
import type { Connection, ConnectionCodeResponse, ConnectionCodeStatus, ConnectionsResponse } from "../types.js";
import { checkClaudeKey, CLAUDE_KEY_URL, ClaudeError } from "../upstream/claude.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";
import {
  checkMdblist,
  MDBLIST_KEY_URL,
  MdblistError,
  pollMdblistSignIn,
  startMdblistSignIn,
  type MdblistCode,
} from "../upstream/mdblist.js";
import { forgetTmdbKey, saveTmdbKey } from "./person.js";

const MOST_CODES = 20;

export interface ConnectionServices {
  connections: ConnectionStore;
  tmdbKey: TmdbKeyStore;
  homeAssistant: HomeAssistantStore;
  ratings: RatingsService;
  desk: ClaudeDesk;
}

/**
 * The optional accounts, in one list that is the same in the dashboard and in
 * every app. An administrator changes them from the dashboard or from their own
 * phone or computer; a TV can't, because anyone in the room can use it.
 */
export function registerConnectionRoutes(app: FastifyInstance, config: AppConfig, services: ConnectionServices): void {
  const { connections, tmdbKey, homeAssistant, ratings, desk } = services;
  const timeoutMs = config.requestTimeoutMs * 4;
  const clientId = config.mdblistClientId;
  /** Sign-ins under way, by an id that says nothing about MDBList's own secret code. */
  const codes = new Map<string, MdblistCode & { userId: string; nextPoll: number; result?: ConnectionCodeStatus["state"] }>();

  async function list(auth: AuthContext): Promise<ConnectionsResponse> {
    const mayMention = await someoneHasWatched(config, auth);
    const mdblist = connections.mdblist();
    const tmdb = tmdbKey.get();
    const claude = connections.claude();
    const home = homeAssistant.get();
    const status = (record: { addedAt: string; addedBy: string } | null | undefined, refused = false) => ({
      state: record ? (refused ? "refused" as const : "connected" as const) : "off" as const,
      ...(record?.addedAt ? { addedAt: record.addedAt } : {}),
      ...(record?.addedBy ? { addedBy: record.addedBy } : {}),
    });
    const all: Connection[] = [
      {
        id: "mdblist",
        name: "MDBList",
        adds: "Ratings and reviews",
        detail: "See what audiences thought too, with more reviews and scores for shows.",
        note: "Free. MDBList is told which titles are opened, never by whom.",
        ...status(mdblist, ratings.refused()),
        methods: clientId ? ["code", "key"] : ["key"],
        keyUrl: MDBLIST_KEY_URL,
        suggest: mayMention && !mdblist && !connections.isQuiet("mdblist"),
      },
      {
        id: "claude",
        name: "Claude",
        adds: "Film notes and guides from Claude",
        detail: "Short introductions to movies, what to watch after them, and guides to a director or genre.",
        note: "The only extra that costs money: a few cents of Claude API credit for each new movie, and about 50 cents for a guide, which includes searching the web. Claude Max plans include some each month. Claude is sent the title or subject and its Wikipedia article, never who asked.",
        ...status(claude, desk.refused()),
        methods: ["key"],
        keyUrl: CLAUDE_KEY_URL,
        suggest: mayMention && !claude && !connections.isQuiet("claude"),
        ...(claude ? {
          ai: {
            enabled: claude.enabled,
            monthlyLimitCents: claude.monthlyLimitCents,
            spentCents: Math.ceil((connections.spent() / MICROS) * 100),
          },
        } : {}),
      },
      {
        id: "tmdb",
        name: "TMDB",
        adds: "Full filmographies",
        detail: "See everything an actor or director has made, not only what you have.",
        note: "Free. TMDB is told which people are looked up, never by whom.",
        ...status(tmdb),
        methods: ["key"],
        keyUrl: "https://www.themoviedb.org/settings/api",
        suggest: mayMention && !tmdb && !connections.isQuiet("tmdb"),
      },
      {
        id: "trailers",
        name: "YouTube",
        adds: "Trailers",
        detail: "Play trailers inside Churn on every device. Without it, they open in YouTube.",
        note: "Free. Your server gets the trailer from YouTube, which YouTube’s terms don’t allow. It may stop working at times.",
        ...status(connections.trailers()),
        methods: ["switch"],
        suggest: false,
      },
      {
        id: "home-assistant",
        name: "Home Assistant",
        adds: "Open Churn on Apple TV",
        detail: "Start something from your phone, even when Churn isn’t open on the TV.",
        note: "Free. Nothing leaves your home network.",
        ...status(home),
        methods: ["web"],
        suggest: false,
      },
    ];
    return { connections: all };
  }

  const admin = async (request: FastifyRequest) => requireConnectionAdmin(request, config);

  app.get("/api/settings/connections", async (request, reply) => {
    reply.header("cache-control", "no-store");
    return list(await admin(request));
  });

  app.put<{ Params: { id: string }; Body: { apiKey?: unknown } }>("/api/settings/connections/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    const { id } = request.params;
    if (id === "tmdb") {
      await saveTmdbKey(config, tmdbKey, request.body?.apiKey, auth.user.name);
      return list(auth);
    }
    if (id !== "mdblist" && id !== "claude") throw unknownConnection();
    const name = id === "mdblist" ? "MDBList" : "Claude";
    const apiKey = typeof request.body?.apiKey === "string" ? request.body.apiKey.trim() : "";
    if (!/^[\x21-\x7e]{8,1024}$/.test(apiKey)) {
      throw new ApiError(400, "invalid_key", `Paste the API key from ${name}`);
    }
    try {
      if (id === "mdblist") await checkMdblist({ apiKey }, timeoutMs);
      else await checkClaudeKey(apiKey, timeoutMs);
    } catch (error) {
      if ((error instanceof MdblistError && error.kind === "refused") ||
          (error instanceof ClaudeError && error.kind === "invalid_key")) {
        throw new ApiError(400, "invalid_key", `${name} did not accept that key`);
      }
      throw new ApiError(502, "service_unreachable", `Could not reach ${name} to check the key. Try again.`);
    }
    if (id === "mdblist") {
      await connections.connectMdblist({ apiKey }, auth.user.name);
      ratings.forget();
    } else {
      await connections.connectClaude(apiKey, auth.user.name);
      desk.forgetRefusal();
    }
    return list(auth);
  });

  app.delete<{ Params: { id: string } }>("/api/settings/connections/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    const { id } = request.params;
    if (id === "tmdb") await forgetTmdbKey(tmdbKey);
    else if (id === "trailers") await connections.disconnect(id);
    else if (id === "mdblist" || id === "claude") {
      await connections.disconnect(id);
      if (id === "mdblist") ratings.forget();
      else desk.forgetRefusal();
    } else throw unknownConnection();
    // Someone who takes it out doesn't want to be asked to put it back.
    await connections.quieten(id);
    return list(auth);
  });

  /** For an extra with no account, which is only on or off. DELETE turns it off. */
  app.post<{ Params: { id: string } }>("/api/settings/connections/:id/on", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    if (request.params.id !== "trailers") throw unknownConnection();
    await connections.turnOnTrailers(auth.user.name);
    return list(auth);
  });

  app.put<{ Body: { enabled?: unknown; monthlyLimitCents?: unknown } }>(
    "/api/settings/connections/claude/options",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const auth = await admin(request);
      const { enabled, monthlyLimitCents } = request.body ?? {};
      if (typeof enabled !== "boolean" || !Number.isInteger(monthlyLimitCents) ||
          (monthlyLimitCents as number) < 100 || (monthlyLimitCents as number) > MAX_MONTHLY_LIMIT_CENTS) {
        throw new ApiError(400, "invalid_options", "Choose a monthly limit from $1 to $100");
      }
      if (!connections.claude()) throw new ApiError(409, "not_connected", "Connect Claude first");
      await connections.setClaudeOptions({ enabled, monthlyLimitCents: monthlyLimitCents as number });
      return list(auth);
    },
  );

  app.post<{ Params: { id: string } }>("/api/settings/connections/:id/quiet", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    if (!["mdblist", "claude", "tmdb"].includes(request.params.id)) throw unknownConnection();
    await connections.quieten(request.params.id);
    return list(auth);
  });

  app.post("/api/settings/connections/mdblist/code", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    if (!clientId) throw new ApiError(404, "code_unavailable", "Paste a key from MDBList instead");
    let started: MdblistCode;
    try {
      started = await startMdblistSignIn(clientId, timeoutMs, Date.now());
    } catch {
      throw new ApiError(502, "service_unreachable", "Could not reach MDBList. Try again.");
    }
    for (const [id, code] of codes) if (code.expiresAt <= Date.now()) codes.delete(id);
    if (codes.size >= MOST_CODES) codes.delete(codes.keys().next().value!);
    const id = randomUUID();
    codes.set(id, { ...started, userId: auth.user.id, nextPoll: Date.now() + started.intervalMs });
    const response: ConnectionCodeResponse = {
      id,
      code: started.code,
      url: started.url,
      expiresInSeconds: Math.max(0, Math.round((started.expiresAt - Date.now()) / 1000)),
    };
    return response;
  });

  app.get<{ Params: { codeId: string } }>("/api/settings/connections/mdblist/code/:codeId", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = await admin(request);
    const code = codes.get(request.params.codeId);
    if (!code || code.userId !== auth.user.id || !clientId) return { state: "expired" } satisfies ConnectionCodeStatus;
    if (code.result) return { state: code.result } satisfies ConnectionCodeStatus;
    const now = Date.now();
    if (code.expiresAt <= now) return { state: "expired" } satisfies ConnectionCodeStatus;
    // However often an app asks, MDBList is asked no faster than it allows.
    if (code.nextPoll > now) return { state: "waiting" } satisfies ConnectionCodeStatus;
    code.nextPoll = now + code.intervalMs;
    let answer: Awaited<ReturnType<typeof pollMdblistSignIn>>;
    try {
      answer = await pollMdblistSignIn(clientId, code.deviceCode, timeoutMs, now);
    } catch {
      return { state: "waiting" } satisfies ConnectionCodeStatus;
    }
    if (answer === "slow_down") {
      code.intervalMs += 5000;
      code.nextPoll = Date.now() + code.intervalMs;
      return { state: "waiting" } satisfies ConnectionCodeStatus;
    }
    if (typeof answer === "string") {
      if (answer !== "waiting") code.result = answer;
      return { state: answer } satisfies ConnectionCodeStatus;
    }
    await connections.connectMdblist(answer, auth.user.name);
    ratings.forget();
    code.result = "connected";
    return { state: "connected" } satisfies ConnectionCodeStatus;
  });
}

function unknownConnection(): ApiError {
  return new ApiError(404, "unknown_connection", "There is no such connection");
}

/**
 * An administrator, in the dashboard or on their own paired phone or computer.
 * A paired device stays signed in for good and remembers who was an
 * administrator when it was paired, so that is asked again of Jellyfin.
 */
async function requireConnectionAdmin(request: FastifyRequest, config: AppConfig): Promise<AuthContext> {
  const auth = requireAuth(request);
  const forbidden = () => new ApiError(403, "forbidden", "Only an administrator can change connections, and not from a TV");
  if (!auth.user.isAdmin) throw forbidden();
  if (auth.kind !== "device") return auth;
  if (auth.deviceKind !== "phone" && auth.deviceKind !== "computer") throw forbidden();
  let users;
  try {
    users = await createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs).listUsers();
  } catch {
    throw new ApiError(503, "jellyfin_unreachable", "Could not check with Jellyfin that you are an administrator. Try again.");
  }
  const policy = users.find((user) => user.Id === auth.user.id)?.Policy;
  if (policy?.IsAdministrator !== true || policy.IsDisabled === true) throw forbidden();
  return auth;
}
