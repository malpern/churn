import type { FastifyInstance } from "fastify";

import { requireAuth } from "../auth.js";
import { ApiError } from "../errors.js";
import type { SignInAlertSender, SignInAlertStore } from "../sign-in-alerts.js";

/** APNs device tokens are bytes shown as hex. */
const TOKEN_PATTERN = /^(?:[0-9a-f]{2}){8,256}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

/**
 * A paired phone registers its APNs device token here, to be told when a
 * TV starts signing in (see sign-in-alerts.ts). Deploy-only.
 */
export function registerSignInAlertRoutes(
  app: FastifyInstance,
  deps: { store: SignInAlertStore; sender: SignInAlertSender | undefined; now?: () => number },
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
    });
    return reply.code(204).send();
  });

  app.delete("/api/sign-in-alerts", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    deps.store.remove(auth.deviceId);
    return reply.code(204).send();
  });
}
