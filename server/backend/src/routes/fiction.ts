import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { requireAuth } from "../auth.js";
import type { AppConfig } from "../config.js";
import { createFictionCalendar } from "../fiction-calendar.js";
import { ErrorResponse, ref } from "../schemas/common.js";
import { FictionCalendarResponse } from "../schemas/fiction.js";

export function registerFictionCalendarRoute(app: FastifyInstance, config: AppConfig) {
  const calendar = config.fictionTimeZone ? createFictionCalendar({
    stateDir: config.stateDir,
    timeZone: config.fictionTimeZone,
    onWarning: (message) => app.log.warn(message),
  }) : undefined;
  if (calendar) {
    app.addHook("onReady", async () => { calendar.start(); });
    app.addHook("onClose", async () => { await calendar.stop(); });
  }

  app.withTypeProvider<TypeBoxTypeProvider>().get("/api/discover/this-day", {
    schema: {
      operationId: "getFictionCalendar",
      tags: ["Discovery"],
      response: { 200: ref(FictionCalendarResponse), default: ref(ErrorResponse) },
    },
  }, async (request, reply) => {
    requireAuth(request);
    reply.header("Cache-Control", "private, no-store");
    return calendar?.read() ?? { status: "disabled" as const };
  });
}
