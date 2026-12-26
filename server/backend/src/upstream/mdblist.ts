/**
 * MDBList, an optional account that adds audience scores, Metacritic and more
 * reviews. Its API: https://api.mdblist.com/docs/. Only the TMDB id of a title is sent.
 */
import type { MdblistCredential } from "../connections.js";

const API = "https://api.mdblist.com";
export const MDBLIST_KEY_URL = "https://mdblist.com/preferences/#api";
/** Renew a sign-in this long before it ends. */
const RENEW_EARLY_MS = 24 * 60 * 60 * 1000;

export class MdblistError extends Error {
  constructor(readonly kind: "refused" | "limit" | "unreachable") {
    super(`MDBList: ${kind}`);
  }
}

export interface MdblistRating {
  source?: string;
  /** Out of 100, whatever the source's own scale. Null when it has none. */
  score?: number | null;
  value?: number | null;
  votes?: number | null;
  url?: string | null;
}

export interface MdblistReview {
  author?: string;
  content?: string;
  provider_id?: number;
}

export interface MdblistTitle {
  ratings?: MdblistRating[];
  reviews?: MdblistReview[];
}

type Signed = Extract<MdblistCredential, { accessToken: string }>;

async function ask(url: URL, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    // The address can hold the key, so a redirect must never carry it elsewhere.
    return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new MdblistError("unreachable");
  }
}

async function get<T>(path: string, credential: MdblistCredential, timeoutMs: number): Promise<T | null> {
  const url = new URL(`${API}${path}`);
  const headers: Record<string, string> = { accept: "application/json" };
  if ("apiKey" in credential) url.searchParams.set("apikey", credential.apiKey);
  else headers.authorization = `Bearer ${credential.accessToken}`;
  const response = await ask(url, { headers }, timeoutMs);
  if (response.status === 404) return null;
  if (response.status === 401 || response.status === 403) throw new MdblistError("refused");
  if (response.status === 429) throw new MdblistError("limit");
  if (!response.ok) throw new MdblistError("unreachable");
  try {
    return (await response.json()) as T;
  } catch {
    throw new MdblistError("unreachable");
  }
}

export async function checkMdblist(credential: MdblistCredential, timeoutMs: number): Promise<void> {
  if ((await get("/user", credential, timeoutMs)) === null) throw new MdblistError("unreachable");
}

/** A title's scores and reviews, or null when MDBList doesn't know it. */
export function mdblistTitle(
  kind: "movie" | "show",
  tmdbId: number,
  credential: MdblistCredential,
  timeoutMs: number,
): Promise<MdblistTitle | null> {
  return get(`/tmdb/${kind}/${tmdbId}/?append_to_response=review`, credential, timeoutMs);
}

async function oauth(path: string, form: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>> {
  const response = await ask(new URL(`${API}/oauth/${path}/`), {
    method: "POST",
    body: new URLSearchParams(form),
    headers: { accept: "application/json" },
  }, timeoutMs);
  if (response.status >= 500) throw new MdblistError("unreachable");
  return ((await response.json().catch(() => null)) ?? {}) as Record<string, unknown>;
}

function signedIn(answer: Record<string, unknown>, now: number, refreshToken?: string): Signed | null {
  const refresh = typeof answer.refresh_token === "string" ? answer.refresh_token : refreshToken;
  if (typeof answer.access_token !== "string" || !refresh) return null;
  const seconds = typeof answer.expires_in === "number" ? answer.expires_in : 3600;
  return { accessToken: answer.access_token, refreshToken: refresh, expiresAt: now + seconds * 1000 };
}

export interface MdblistCode {
  deviceCode: string;
  code: string;
  /** Where to approve it, with the code already filled in. */
  url: string;
  expiresAt: number;
  intervalMs: number;
}

/** Start signing in with a code, which someone approves on MDBList's own page. */
export async function startMdblistSignIn(clientId: string, timeoutMs: number, now: number): Promise<MdblistCode> {
  const answer = await oauth("device-authorization", { client_id: clientId, scope: "write" }, timeoutMs);
  const { device_code, user_code, verification_uri_complete, verification_uri } = answer;
  const page = typeof verification_uri_complete === "string" ? verification_uri_complete : verification_uri;
  if (typeof device_code !== "string" || typeof user_code !== "string" || typeof page !== "string") {
    throw new MdblistError("refused");
  }
  // Apps open this address, so it must be MDBList's own.
  if (!URL.canParse(page) || new URL(page).origin !== "https://mdblist.com") throw new MdblistError("refused");
  return {
    deviceCode: device_code,
    code: user_code,
    url: page,
    expiresAt: now + (typeof answer.expires_in === "number" ? answer.expires_in : 300) * 1000,
    intervalMs: (typeof answer.interval === "number" ? answer.interval : 5) * 1000,
  };
}

export async function pollMdblistSignIn(
  clientId: string,
  deviceCode: string,
  timeoutMs: number,
  now: number,
): Promise<Signed | "waiting" | "slow_down" | "denied" | "expired"> {
  const answer = await oauth("token", {
    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    device_code: deviceCode,
    client_id: clientId,
  }, timeoutMs);
  const signed = signedIn(answer, now);
  if (signed) return signed;
  if (answer.error === "authorization_pending") return "waiting";
  if (answer.error === "slow_down") return "slow_down";
  return answer.error === "access_denied" ? "denied" : "expired";
}

export function needsRenewal(credential: MdblistCredential, now: number): credential is Signed {
  return "accessToken" in credential && credential.expiresAt - RENEW_EARLY_MS <= now;
}

export async function renewMdblist(clientId: string, credential: Signed, timeoutMs: number, now: number): Promise<Signed> {
  const answer = await oauth("token", {
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken,
    client_id: clientId,
  }, timeoutMs);
  const signed = signedIn(answer, now, credential.refreshToken);
  if (!signed) throw new MdblistError("refused");
  return signed;
}
