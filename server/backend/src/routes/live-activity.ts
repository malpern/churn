import type { FastifyInstance } from "fastify";

import { requireAuth } from "../auth.js";
import { ApiError } from "../errors.js";
import type { LiveActivityPusher, LiveActivityStore } from "../live-activity-push.js";

/** APNs tokens are bytes shown as hex; Live Activity tokens are tens of bytes. */
const TOKEN_PATTERN = /^(?:[0-9a-f]{2}){8,256}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

interface RegistrationBody {
  token: string;
  environment: "development" | "production";
  bundleId: string;
}

function parseBody(body: unknown): RegistrationBody {
  const record = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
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
  return { token, environment, bundleId };
}

/**
 * A paired iPhone registers its Live Activity's push token here; Churn then
 * pushes download progress to it (see live-activity-push.ts). Deploy-only.
 */
export function registerLiveActivityRoutes(
  app: FastifyInstance,
  deps: { store: LiveActivityStore; pusher: LiveActivityPusher | undefined; now?: () => number },
): void {
  const now = deps.now ?? Date.now;

  app.post<{ Body: unknown }>("/api/live-activity", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    if (!deps.pusher) {
      throw new ApiError(
        501,
        "live_activity_push_unavailable",
        "This Churn can't push Live Activity updates: no APNs key is set up.",
      );
    }
    if (auth.kind !== "device") {
      throw new ApiError(403, "device_only", "Only a paired device can register a Live Activity.");
    }
    const body = parseBody(request.body);
    const existing = deps.store.get(auth.deviceId);
    const same =
      existing?.token === body.token &&
      existing.environment === body.environment &&
      existing.bundleId === body.bundleId;
    if (!same) {
      // A new token is a new activity: start over, so it gets the first push.
      deps.store.put({ deviceId: auth.deviceId, ...body, registeredAt: now() });
    }
    deps.pusher.wake();
    return reply.code(204).send();
  });

  app.delete("/api/live-activity", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    deps.store.remove(auth.deviceId);
    return reply.code(204).send();
  });
}
