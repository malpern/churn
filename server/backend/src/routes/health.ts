import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";

import { ErrorResponse, ref } from "../schemas/common.js";
import { HealthResponse } from "../schemas/system.js";

import { API_FEATURES, API_VERSIONS, CURRENT_API_VERSION } from "../api-version.js";
import type { MetaResponse } from "../types.js";

/** Optional features that depend on how this server is set up. */
export const LIVE_ACTIVITY_PUSH_FEATURE = "live-activity-push";
/** Phones can be alerted when a device starts signing in. */
export const SIGN_IN_ALERTS_FEATURE = "sign-in-alerts";
/** Phones and computers are told when a download is ready to watch, even with the app closed. */
export const READY_ALERTS_FEATURE = "ready-alerts";

export function registerHealthRoutes(
  app: FastifyInstance,
  options: { liveActivityPush?: boolean; signInAlerts?: boolean; appLink?: string | undefined } = {},
): void {
  const features = [
    ...API_FEATURES,
    ...(options.liveActivityPush ? [LIVE_ACTIVITY_PUSH_FEATURE] : []),
    ...(options.signInAlerts ? [SIGN_IN_ALERTS_FEATURE, READY_ALERTS_FEATURE, "ready-claim-replay"] : []),
  ];
  app.withTypeProvider<TypeBoxTypeProvider>().get("/api/health", {
    schema: {
      operationId: "getHealth",
      tags: ["system"],
      summary: "Check that the backend is running",
      security: [],
      response: { 200: ref(HealthResponse), default: ref(ErrorResponse) },
    },
  }, async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { status: "ok" as const };
  });

  // Public, like /api/health: a client checks it before signing in.
  app.get("/api/meta", async (_request, reply): Promise<MetaResponse> => {
    reply.header("cache-control", "no-store");
    return {
      api: { versions: [...API_VERSIONS], current: CURRENT_API_VERSION },
      features: [...features],
      ...(options.appLink ? { appLink: options.appLink } : {}),
    };
  });
}
