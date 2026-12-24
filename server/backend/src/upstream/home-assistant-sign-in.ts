/**
 * Signing in to Home Assistant from churn's settings, instead of pasting a
 * token. An administrator signs in on Home Assistant's own page, which sends
 * them back with a code, and churn trades the code for a sign-in it renews.
 * https://developers.home-assistant.io/docs/auth_api
 */

import { createHash, randomBytes } from "node:crypto";

import { HomeAssistantError } from "./home-assistant.js";

/** A sign-in as churn keeps it. */
export interface HomeAssistantSignIn {
  refreshToken: string;
  /** The churn address it was made for. Home Assistant wants the same one each time. */
  clientId: string;
}

export interface AccessToken {
  token: string;
  /** How long it lasts. */
  seconds: number;
}

/** What sending someone to Home Assistant's sign-in page takes. */
export interface SignInPage {
  url: string;
  state: string;
  /** Proves it was churn that asked, where Home Assistant supports it (PKCE). */
  verifier?: string;
}

/** Where Home Assistant sends the browser back to. */
export function returnAddress(clientId: string): string {
  return new URL("/api/settings/home-assistant/callback", clientId).href;
}

export async function signInPage(address: string, clientId: string, timeoutMs: number): Promise<SignInPage> {
  const verifier = (await provesRequests(address, timeoutMs)) ? randomBytes(32).toString("base64url") : undefined;
  const state = randomBytes(24).toString("base64url");
  const url = new URL("/auth/authorize", address);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: returnAddress(clientId),
    state,
    ...(verifier
      ? { code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" }
      : {}),
  }).toString();
  return { url: url.href, state, ...(verifier ? { verifier } : {}) };
}

/** Also finds out whether it is a Home Assistant at all. Older ones don't describe their sign-in. */
async function provesRequests(address: string, timeoutMs: number): Promise<boolean> {
  const response = await ask(`${address}/.well-known/oauth-authorization-server`, { timeoutMs });
  if (response.ok) {
    const about = (await json(response)) as { code_challenge_methods_supported?: unknown } | null;
    const methods = about?.code_challenge_methods_supported;
    return Array.isArray(methods) && methods.includes("S256");
  }
  await response.body?.cancel();
  const older = await ask(`${address}/auth/providers`, { timeoutMs });
  await older.body?.cancel();
  if (response.status !== 404 || !older.ok) throw notHomeAssistant();
  return false;
}

export async function finishSignIn(
  address: string,
  clientId: string,
  code: string,
  verifier: string | undefined,
  timeoutMs: number,
): Promise<{ signIn: HomeAssistantSignIn; access: AccessToken }> {
  const answer = await tokens(address, timeoutMs, {
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    ...(verifier ? { code_verifier: verifier } : {}),
  });
  if (typeof answer.refresh_token !== "string" || !answer.refresh_token) throw notHomeAssistant();
  return { signIn: { refreshToken: answer.refresh_token, clientId }, access: accessOf(answer) };
}

export async function renew(address: string, signIn: HomeAssistantSignIn, timeoutMs: number): Promise<AccessToken> {
  return accessOf(
    await tokens(address, timeoutMs, {
      grant_type: "refresh_token",
      refresh_token: signIn.refreshToken,
      client_id: signIn.clientId,
    }),
  );
}

/** Ends the sign-in there too. If Home Assistant is down, it lapses by itself in 90 days. */
export async function revoke(address: string, signIn: HomeAssistantSignIn, timeoutMs: number): Promise<void> {
  try {
    const form = new URLSearchParams({ token: signIn.refreshToken });
    const response = await ask(`${address}/auth/revoke`, { timeoutMs, form });
    await response.body?.cancel();
  } catch {
    // Churn has forgotten it either way.
  }
}

interface TokenAnswer {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
}

async function tokens(address: string, timeoutMs: number, form: Record<string, string>): Promise<TokenAnswer> {
  const response = await ask(`${address}/auth/token`, { timeoutMs, form: new URLSearchParams(form) });
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    await response.body?.cancel();
    // 403 can pass, such as a user switched off for now. The others can't.
    throw new HomeAssistantError(
      response.status === 403 ? "invalid_token" : "signed_out",
      "Home Assistant did not accept churn's sign-in",
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new HomeAssistantError("http", `Home Assistant returned HTTP ${response.status}`);
  }
  return ((await json(response)) ?? {}) as TokenAnswer;
}

function accessOf(answer: TokenAnswer): AccessToken {
  if (typeof answer.access_token !== "string" || !answer.access_token) throw notHomeAssistant();
  const seconds = typeof answer.expires_in === "number" && answer.expires_in > 0 ? answer.expires_in : 0;
  return { token: answer.access_token, seconds };
}

async function ask(url: string, options: { timeoutMs: number; form?: URLSearchParams }): Promise<Response> {
  try {
    return await fetch(url, {
      ...(options.form ? { method: "POST", body: options.form } : {}),
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch {
    throw new HomeAssistantError("unreachable", "Home Assistant could not be reached");
  }
}

async function json(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw notHomeAssistant();
  }
}

function notHomeAssistant(): HomeAssistantError {
  return new HomeAssistantError("http", "That address did not answer like Home Assistant");
}
