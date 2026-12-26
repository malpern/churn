import type { AuthContext } from "./auth.js";
import type { AppConfig } from "./config.js";
import { createJellyfinClient } from "./upstream/jellyfin.js";

/** Once anyone has watched something, they have; "not yet" is re-checked. */
const NOT_WATCHED_TTL_MS = 10 * 60 * 1000;
let watched: { value: boolean; expires: number } | null = null;

/** For tests. */
export function clearWatched(): void {
  watched = null;
}

/**
 * Whether anyone in the household has finished a movie or an episode, so churn
 * is set up and in use and an optional extra may be mentioned. The signed-in
 * administrator is checked first; the rest through the server's Jellyfin key.
 * Errors read as "not yet", which only delays a suggestion.
 */
export async function someoneHasWatched(config: AppConfig, auth: AuthContext): Promise<boolean> {
  if (watched && (watched.value || watched.expires > Date.now())) return watched.value;
  let value = false;
  try {
    value = await createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs, auth.accessToken, {
      deviceId: auth.deviceId,
    }).hasPlayedAnything(auth.user.id);
    if (!value && config.services.jellyfin.apiKey) {
      const server = createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs);
      const users = await server.listUsers();
      for (const user of users.slice(0, 20)) {
        if (user.Id && user.Id !== auth.user.id && (await server.hasPlayedAnything(user.Id))) {
          value = true;
          break;
        }
      }
    }
  } catch {
    value = false;
  }
  watched = { value, expires: Date.now() + NOT_WATCHED_TTL_MS };
  return value;
}
