/**
 * The few Home Assistant calls churn makes when an administrator has connected
 * one: list the media players, and open a churn:// link on one of them.
 */

import { TV_ID_PATTERN, type HomeAssistantTv } from "../home-assistant.js";

export class HomeAssistantError extends Error {
  constructor(
    readonly kind: "invalid_token" | "signed_out" | "unreachable" | "http" | "tv_missing" | "tv_unavailable" | "tv_asleep",
    message: string,
  ) {
    super(message);
  }
}

export interface HomeAssistantConnection {
  address: string;
  token: string;
  timeoutMs: number;
}

interface EntityState {
  entity_id?: string;
  state?: string;
  attributes?: { friendly_name?: unknown; supported_features?: unknown };
}

/** `MediaPlayerEntityFeature.PLAY_MEDIA` in Home Assistant. */
const PLAY_MEDIA = 512;
/** How long a sleeping TV gets to wake: this many looks, a second apart. */
const WAKE_LOOKS = 10;

async function call(
  ha: HomeAssistantConnection,
  pathname: string,
  body?: unknown,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(`${ha.address}${pathname}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${ha.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // The token is for this address only.
      redirect: "error",
      signal: AbortSignal.timeout(ha.timeoutMs),
    });
  } catch {
    throw new HomeAssistantError("unreachable", "Home Assistant could not be reached");
  }
  if (response.status === 401 || response.status === 403) {
    throw new HomeAssistantError("invalid_token", "Home Assistant did not accept the token");
  }
  return response;
}

async function read<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new HomeAssistantError("http", `Home Assistant returned HTTP ${response.status}`);
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new HomeAssistantError("http", "That address did not answer like Home Assistant");
  }
}

/**
 * Every media player that can be sent something to play. Which of them are
 * Apple TVs is for the administrator to say: Home Assistant tells only its own
 * administrators, counts anyone else asking as a failed login, and churn
 * shouldn't need an administrator's token.
 */
export async function listTvs(ha: HomeAssistantConnection): Promise<HomeAssistantTv[]> {
  const states = await read<EntityState[]>(await call(ha, "/api/states"));
  if (!Array.isArray(states)) {
    throw new HomeAssistantError("http", "That address did not answer like Home Assistant");
  }
  return states
    .filter((state) => typeof state?.entity_id === "string" && TV_ID_PATTERN.test(state.entity_id))
    .filter((state) => canPlayMedia(state.attributes?.supported_features))
    .map((state) => ({ id: state.entity_id!, name: nameOf(state) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function canPlayMedia(features: unknown): boolean {
  return typeof features === "number" && (features & PLAY_MEDIA) !== 0;
}

function nameOf(state: EntityState): string {
  const name = state.attributes?.friendly_name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 80) : state.entity_id!;
}

/**
 * Opens a link on an Apple TV, waking it first. Home Assistant answers 200 even
 * when it did nothing because the TV was off or not connected, so its state is
 * checked before. It can't say whether the app then opened.
 */
export async function openOnTv(
  ha: HomeAssistantConnection,
  tvId: string,
  link: string,
  wait: (ms: number) => Promise<void>,
): Promise<void> {
  let state = await tvState(ha, tvId);
  if (state === "unavailable") {
    throw new HomeAssistantError("tv_unavailable", "Home Assistant can't reach that TV");
  }
  if (isOff(state)) {
    await service(ha, "turn_on", { entity_id: tvId });
    for (let look = 0; look < WAKE_LOOKS && (isOff(state) || state === "unavailable"); look += 1) {
      await wait(1000);
      state = await tvState(ha, tvId);
    }
    if (isOff(state) || state === "unavailable") {
      throw new HomeAssistantError("tv_asleep", "The TV didn't wake up");
    }
  }
  await service(ha, "play_media", {
    entity_id: tvId,
    media_content_type: "url",
    media_content_id: link,
  });
}

function isOff(state: string): boolean {
  return state === "off" || state === "standby";
}

async function tvState(ha: HomeAssistantConnection, tvId: string): Promise<string> {
  const response = await call(ha, `/api/states/${encodeURIComponent(tvId)}`);
  if (response.status === 404) {
    throw new HomeAssistantError("tv_missing", "Home Assistant no longer has that TV");
  }
  return (await read<EntityState>(response)).state ?? "unknown";
}

async function service(ha: HomeAssistantConnection, name: string, data: unknown): Promise<void> {
  const response = await call(ha, `/api/services/media_player/${name}`, data);
  await response.body?.cancel();
  if (!response.ok) {
    throw new HomeAssistantError("http", `Home Assistant returned HTTP ${response.status}`);
  }
}
