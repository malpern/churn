import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import http2 from "node:http2";

/**
 * Apple Push Notification service, for Live Activity updates: token-based
 * (JWT) auth over HTTP/2, one connection per APNs host, kept open between
 * pushes as Apple asks.
 */

export type ApnsEnvironment = "development" | "production";

export interface ApnsCredentials {
  /** The .p8 auth key, PEM. */
  key: string;
  keyId: string;
  teamId: string;
}

export interface ApnsRequest {
  environment: ApnsEnvironment;
  /** Device (here: Live Activity push) token, lowercase hex. */
  token: string;
  headers: Record<string, string>;
  payload: unknown;
}

export interface ApnsResult {
  status: number;
  /** APNs' `reason` for a failure, such as "BadDeviceToken". */
  reason?: string;
}

/** Only failures known to precede dispatch can be retried without duplicating a push. */
export class ApnsNotSent extends Error {}
export function notDispatched(error:unknown): boolean {
  if (error instanceof ApnsNotSent) return true;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return !!code && ["ECONNREFUSED","ENOTFOUND","EAI_AGAIN","ENETUNREACH","EHOSTUNREACH",
    "CERT_HAS_EXPIRED","UNABLE_TO_VERIFY_LEAF_SIGNATURE","ERR_TLS_CERT_ALTNAME_INVALID"].includes(code);
}

export interface ApnsSender {
  send(request: ApnsRequest): Promise<ApnsResult>;
  close(): void;
}

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: "https://api.push.apple.com",
  development: "https://api.sandbox.push.apple.com",
};

/** Apple refuses a provider token older than an hour; renew well before. */
const JWT_LIFETIME_MS = 50 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

/** An ES256 provider token, cached and renewed every 50 minutes. */
export function createApnsTokenSigner(
  credentials: ApnsCredentials,
  options: { now?: () => number } = {},
) {
  const now = options.now ?? Date.now;
  const key: KeyObject = createPrivateKey(credentials.key);
  let cached: { token: string; issuedAt: number } | undefined;

  return {
    token(): string {
      const current = now();
      if (cached && current - cached.issuedAt < JWT_LIFETIME_MS) return cached.token;
      const header = base64url(JSON.stringify({ alg: "ES256", kid: credentials.keyId }));
      const claims = base64url(JSON.stringify({ iss: credentials.teamId, iat: Math.floor(current / 1000) }));
      const signingInput = `${header}.${claims}`;
      const signature = sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });
      cached = { token: `${signingInput}.${base64url(signature)}`, issuedAt: current };
      return cached.token;
    },
    /** Forget the cached token, after APNs said it was expired or invalid. */
    reset(): void {
      cached = undefined;
    },
  };
}

export type ApnsTokenSigner = ReturnType<typeof createApnsTokenSigner>;

/** The real sender, over node:http2. */
export function createHttp2ApnsSender(
  signer: ApnsTokenSigner,
  options: { hosts?: Record<ApnsEnvironment, string>; timeoutMs?: number } = {},
): ApnsSender {
  const hosts = options.hosts ?? APNS_HOSTS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const sessions = new Map<string, http2.ClientHttp2Session>();

  function session(origin: string): http2.ClientHttp2Session {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const created = http2.connect(origin);
    const forget = () => {
      if (sessions.get(origin) === created) sessions.delete(origin);
    };
    created.on("error", forget);
    created.on("goaway", forget);
    created.on("close", forget);
    // Don't hold the process open between pushes.
    created.unref();
    sessions.set(origin, created);
    return created;
  }

  return {
    send(request) {
      return new Promise<ApnsResult>((resolve, reject) => {
        let stream: http2.ClientHttp2Stream;
        try {
          stream = session(hosts[request.environment]).request({
            ":method": "POST",
            ":path": `/3/device/${request.token}`,
            authorization: `bearer ${signer.token()}`,
            "content-type": "application/json",
            ...request.headers,
          });
        } catch (error) {
          reject(new ApnsNotSent("Could not create APNs request", {cause:error}));
          return;
        }
        let status = 0;
        let body = "";
        stream.setEncoding("utf8");
        stream.setTimeout(timeoutMs, () => {
          stream.close(http2.constants.NGHTTP2_CANCEL);
          reject(new Error("APNs request timed out"));
        });
        stream.on("response", (headers) => {
          status = Number(headers[":status"] ?? 0);
        });
        stream.on("data", (chunk: string) => {
          body += chunk;
        });
        stream.on("error", error => reject(notDispatched(error)
          ? new ApnsNotSent("APNs connection failed", {cause:error}) : error));
        stream.on("end", () => {
          let reason: string | undefined;
          if (body) {
            try {
              const parsed = JSON.parse(body) as { reason?: unknown };
              if (typeof parsed.reason === "string") reason = parsed.reason;
            } catch {
              // APNs answers failures with JSON; anything else has no reason to report.
            }
          }
          resolve(reason === undefined ? { status } : { status, reason });
        });
        stream.end(JSON.stringify(request.payload));
      });
    },
    close() {
      for (const open of sessions.values()) open.close();
      sessions.clear();
    },
  };
}
