import type { ProfileRecord, SessionStore } from "./auth.js";
import type { AppConfig } from "./config.js";
import { ApiError, isUnauthorized, UpstreamError } from "./errors.js";
import { createJellyfinClient } from "./upstream/jellyfin.js";

/** Adds someone to Churn, with a Jellyfin user of their own. */
export async function addPerson(
  config: AppConfig,
  store: SessionStore,
  input: { name: string; password: string; initialPin: string | null },
): Promise<ProfileRecord> {
  const name = parsePersonName(input.name);
  if (store.getProfileByName(name)) {
    throw new ApiError(409, "profile_exists", "A person with that name already exists");
  }

  const service = config.services.jellyfin;
  if (!service.apiKey) {
    throw new ApiError(503, "jellyfin_unconfigured", "Set JELLYFIN_API_KEY in server/.env");
  }

  const client = createJellyfinClient(service, config.requestTimeoutMs);
  // Jellyfin answers a duplicate name with a bare 400 that hides the reason,
  // so ask it first and report the same conflict the local check reports.
  // A failed listing is not fatal: creating the user reports its own error.
  const nameTakenUpstream = await client
    .listUsers()
    .then((users) => users.some((user) => user.Name?.trim().toLowerCase() === name.toLowerCase()))
    .catch(() => false);
  if (nameTakenUpstream) {
    throw new ApiError(409, "profile_exists", "A Jellyfin user with that name already exists");
  }

  let jellyfinUserId: string | undefined;
  try {
    jellyfinUserId = (await client.createUser(name, input.password)).Id;
  } catch (error) {
    throw personRouteError(error, "Jellyfin could not create that user", "profile_create_failed");
  }
  if (!jellyfinUserId) {
    throw new ApiError(502, "jellyfin_invalid_response", "Jellyfin created the user but returned no id");
  }
  return store.createProfile({ name, jellyfinUserId, initialPin: input.initialPin });
}

/** What Jellyfin takes in a name: letters, digits, spaces and these marks. */
const NAME = /^[\p{L}\p{M}\p{N}\p{Pc} \-'.@+]+$/u;

function parsePersonName(name: string): string {
  // Phones and Macs type the curly one.
  const trimmed = name.trim().replaceAll("\u2019", "'");
  if (!trimmed) {
    throw new ApiError(400, "invalid_request", "A name is required");
  }
  if (trimmed.length > 32) {
    throw new ApiError(400, "invalid_request", "Name is too long");
  }
  if (!NAME.test(trimmed)) {
    throw new ApiError(400, "invalid_name", "Use letters, numbers and spaces in the name");
  }
  return trimmed;
}

export function personRouteError(error: unknown, fallback: string, code: string): ApiError {
  if (error instanceof ApiError) {
    return error;
  }
  if (isUnauthorized(error)) {
    return new ApiError(502, code, "Jellyfin rejected the admin API key");
  }
  if (error instanceof UpstreamError) {
    const detail = error.message;
    if (error.status === 400 || error.status === 409) {
      return new ApiError(409, "profile_exists", detail);
    }
    return new ApiError(502, code, `${fallback}: ${detail}`);
  }
  return new ApiError(502, code, fallback);
}
