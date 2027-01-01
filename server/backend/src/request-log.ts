import type { FastifyHttpOptions, FastifyRequest } from "fastify";
import type { Server } from "node:http";

/** Hides the offline download token, which signs a request in for an hour. */
export function withoutDownloadToken(url: string): string {
  return url.replace(/([?&]dl=)[^&#]*/g, "$1[hidden]");
}

/** The request fields Fastify logs by default, with the download token hidden from the URL. */
export function requestLogger(
  logger: boolean | { write(line: string): void },
): NonNullable<FastifyHttpOptions<Server>["logger"]> {
  if (logger === false) return false;
  return {
    ...(logger === true ? {} : { stream: logger }),
    serializers: {
      req: (request: FastifyRequest) => ({
        method: request.method,
        url: withoutDownloadToken(request.url),
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  };
}
