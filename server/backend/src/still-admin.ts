import type { AppConfig } from "./config.js";
import { ApiError } from "./errors.js";
import { createJellyfinClient } from "./upstream/jellyfin.js";

/**
 * Whether Jellyfin still calls this person an administrator. A paired device
 * stays signed in for good and remembers who was one when it was paired, so
 * anything only an administrator may do from one asks again.
 */
export async function isStillAdmin(config: AppConfig, userId: string): Promise<boolean> {
  let users;
  try {
    users = await createJellyfinClient(config.services.jellyfin, config.requestTimeoutMs).listUsers();
  } catch {
    throw new ApiError(503, "jellyfin_unreachable", "Could not check with Jellyfin that you are an administrator. Try again.");
  }
  const policy = users.find((user) => user.Id === userId)?.Policy;
  return policy?.IsAdministrator === true && policy.IsDisabled !== true;
}
