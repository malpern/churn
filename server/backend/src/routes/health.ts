import type { FastifyInstance } from "fastify";

import { API_FEATURES, API_VERSIONS, CURRENT_API_VERSION } from "../api-version.js";
import type { HealthResponse, MetaResponse } from "../types.js";

/** Optional features that depend on how this server is set up. */
export const LIVE_ACTIVITY_PUSH_FEATURE = "live-activity-push";
/** Phones can be alerted when a device starts signing in. */
export const SIGN_IN_ALERTS_FEATURE = "sign-in-alerts";

export function registerHealthRoutes(
  app: FastifyInstance,
  options: { liveActivityPush?: boolean; signInAlerts?: boolean } = {},
): void {
  const features = [
    ...API_FEATURES,
    ...(options.liveActivityPush ? [LIVE_ACTIVITY_PUSH_FEATURE] : []),
    ...(options.signInAlerts ? [SIGN_IN_ALERTS_FEATURE] : []),
  ];
  app.get("/api/health", async (_request, reply): Promise<HealthResponse> => {
    reply.header("cache-control", "no-store");
    return { status: "ok" };
  });

  // Public, like /api/health: a client checks it before signing in.
  app.get("/api/meta", async (_request, reply): Promise<MetaResponse> => {
    reply.header("cache-control", "no-store");
    return {
      api: { versions: [...API_VERSIONS], current: CURRENT_API_VERSION },
      features: [...features],
    };
  });
}
