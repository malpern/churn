import type { FastifyInstance } from "fastify";

import { requireAuth } from "../auth.js";
import { ApiError } from "../errors.js";
import type { ReadyAlerts } from "../ready-alerts.js";
import type { SignInAlertSender, SignInAlertStore } from "../sign-in-alerts.js";

/** APNs device tokens are bytes shown as hex. */
const TOKEN_PATTERN = /^(?:[0-9a-f]{2}){8,256}$/;
/** What the apps call a title they are waiting for. */
const KEY_PATTERN = /^(?:movie|series|download):[\w:.-]{1,200}$/;
const MAX_CLAIMS = 200;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

/**
 * A paired phone registers its APNs device token here, to be told when a
 * TV starts signing in (see sign-in-alerts.ts). Deploy-only.
 */
export function registerSignInAlertRoutes(
  app: FastifyInstance,
  deps: { store: SignInAlertStore; sender: SignInAlertSender | undefined; ready: ReadyAlerts | undefined; now?: () => number },
): void {
  const now = deps.now ?? Date.now;

  app.post<{ Body: unknown }>("/api/sign-in-alerts", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    if (!deps.sender) {
      throw new ApiError(501, "sign_in_alerts_unavailable", "This Churn can't send alerts: no APNs key is set up.");
    }
    if (auth.kind !== "device" || (auth.deviceKind !== "phone" && auth.deviceKind !== "computer")) {
      throw new ApiError(403, "forbidden", "Only a paired phone or computer is told about devices signing in.");
    }
    const record = (request.body && typeof request.body === "object" ? request.body : {}) as Record<string, unknown>;
    const { token, environment, bundleId } = record;
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
      throw new ApiError(400, "invalid_token", "token must be the push token as lowercase hex");
    }
    if (environment !== "development" && environment !== "production") {
      throw new ApiError(400, "invalid_environment", "environment must be development or production");
    }
    if (typeof bundleId !== "string" || bundleId.length > 155 || !BUNDLE_ID_PATTERN.test(bundleId)) {
      throw new ApiError(400, "invalid_bundle_id", "bundleId must be the app's bundle identifier");
    }
    deps.store.put({
      deviceId: auth.deviceId, token, environment, bundleId, registeredAt: now(),
      ...(auth.deviceKind === "computer" && bundleId === "com.malpern.churn" ? { vpnOnly: true } : {}),
      ...(record.ready === true ? { ready: true } : {}),
    });
    return reply.code(204).send();
  });

  /** A running app asks before it announces arrivals, so they aren't announced twice. */
  app.post<{ Body: unknown }>("/api/ready-alerts/claim", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    if (!deps.ready) {
      throw new ApiError(501, "ready_alerts_unavailable", "This Churn can't send alerts: no APNs key is set up.");
    }
    const keys = (request.body as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys) || keys.length > MAX_CLAIMS || !keys.every((key) => typeof key === "string" && KEY_PATTERN.test(key))) {
      throw new ApiError(400, "invalid_keys", "keys must be titles such as movie:438631 or series:371980");
    }
    const ids=(request.body as {claimIds?:unknown}).claimIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length !== keys.length ||
        !ids.every(id=>typeof id === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))) {
      throw new ApiError(400,"invalid_claim_ids","Each title needs a claim identifier.");
    }
    if (Array.isArray(ids)) {
      const byTitle = new Map<string,string>();
      for (const [i,key] of keys.entries()) {
        const id = (ids[i] as string).toLowerCase();
        if (byTitle.has(key) && byTitle.get(key)!==id) throw new ApiError(400,"conflicting_claim","Use one claim per title.");
        byTitle.set(key,id);
      }
    }
    return { keys: deps.ready.claim(auth.deviceId, keys as string[],ids as string[]|undefined) };
  });

  app.delete("/api/sign-in-alerts", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    deps.store.remove(auth.deviceId);
    return reply.code(204).send();
  });
}
