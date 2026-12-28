import "@fastify/cookie";

import type { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import type { FastifyInstance } from "fastify";
import { Type } from "typebox";

import {
  generatePin,
  requireAdmin,
  type ProfileRecord,
  type SessionStore,
} from "../auth.js";
import type { AppConfig } from "../config.js";
import type { DiskShareService } from "../disk-shares.js";
import type { DeviceInviteStore } from "../device-invites.js";
import { ApiError, UpstreamError } from "../errors.js";
import { addPerson, personRouteError } from "../new-person.js";
import { CreateProfileRequest, ManagedProfile, ProfilePinResponse } from "../schemas/auth.js";
import { ErrorResponse, noContent, ref } from "../schemas/common.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";

export interface ProfileDependencies {
  store: SessionStore;
  /** Links that sign somebody's device in, which a new PIN stops too. */
  invites: Pick<DeviceInviteStore, "revokeForPerson">;
  revokePasskeys: (userId: string) => Promise<void>;
  diskShares: Pick<DiskShareService, "removeOverride">;
}

const ProfileParams = Type.Object({ id: Type.String() });

export function registerProfileRoutes(
  app: FastifyInstance,
  config: AppConfig,
  deps: ProfileDependencies,
): void {
  const api = app.withTypeProvider<TypeBoxTypeProvider>();

  api.get("/api/profiles", {
    schema: {
      operationId: "listProfiles",
      tags: ["profiles"],
      summary: "List people and any PINs still pending",
      description: "Administrators only.",
      response: {
        200: Type.Array(ref(ManagedProfile), { description: "Everyone churn manages." }),
        default: ref(ErrorResponse),
      },
    },
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    return deps.store.listProfiles().map(managedProfile);
  });

  api.post("/api/profiles", {
    schema: {
      operationId: "createProfile",
      tags: ["profiles"],
      summary: "Add a person and their Jellyfin user",
      description: "Administrators only.",
      body: ref(CreateProfileRequest),
      response: {
        201: ref(ProfilePinResponse),
        default: ref(ErrorResponse),
      },
    },
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    const pin = generatePin();
    const profile = await addPerson(config, deps.store, { name: request.body.name, password: pin, initialPin: pin });
    reply.code(201);
    return { profile: managedProfile(profile), pin };
  });

  api.post(
    "/api/profiles/:id/pin",
    {
      schema: {
        operationId: "resetProfilePin",
        tags: ["profiles"],
        summary: "Reset a person's PIN and sign them out",
        description: "Administrators only.",
        params: ProfileParams,
        response: {
          200: ref(ProfilePinResponse),
          default: ref(ErrorResponse),
        },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      requireAdmin(request);
      const profile = requireProfile(deps.store, request.params.id);

      const service = config.services.jellyfin;
      if (!service.apiKey) {
        throw new ApiError(503, "jellyfin_unconfigured", "Jellyfin is not configured");
      }

      const pin = generatePin();
      const client = createJellyfinClient(service, config.requestTimeoutMs);
      try {
        await client.setUserPassword(profile.jellyfinUserId, pin);
      } catch (error) {
        throw personRouteError(error, "Jellyfin could not reset that PIN", "profile_pin_failed");
      }

      deps.store.setProfilePin(profile.id, pin);
      deps.invites.revokeForPerson(profile.id);
      deps.store.destroyAllForUser(profile.jellyfinUserId);
      await deps.revokePasskeys(profile.jellyfinUserId);
      return { profile: managedProfile(profile), pin };
    },
  );

  api.delete("/api/profiles/:id", {
    schema: {
      operationId: "deleteProfile",
      tags: ["profiles"],
      summary: "Delete a person and their Jellyfin user",
      description: "Administrators only.",
      params: ProfileParams,
      response: {
        204: noContent("The person was deleted."),
        default: ref(ErrorResponse),
      },
    },
  }, async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireAdmin(request);
    const profile = requireProfile(deps.store, request.params.id);

    const service = config.services.jellyfin;
    if (service.apiKey) {
      const client = createJellyfinClient(service, config.requestTimeoutMs);
      try {
        await client.deleteUser(profile.jellyfinUserId);
      } catch (error) {
        if (!isNotFound(error)) {
          throw personRouteError(
            error,
            "Jellyfin could not delete that user",
            "profile_delete_failed",
          );
        }
      }
    }

    deps.store.destroyAllForUser(profile.jellyfinUserId);
    deps.store.deleteProfile(profile.id);
    await deps.diskShares.removeOverride(profile.jellyfinUserId);
    await deps.revokePasskeys(profile.jellyfinUserId);
    return reply.code(204).send();
  });
}

function managedProfile(profile: ProfileRecord): ManagedProfile {
  return {
    id: profile.id,
    name: profile.name,
    initialPin: profile.initialPin,
    passwordSet: profile.initialPin === null,
    createdAt: profile.createdAt,
  };
}

function requireProfile(store: SessionStore, id: string): ProfileRecord {
  const profile = store.getProfile(id);
  if (!profile) {
    throw new ApiError(404, "profile_not_found", "Person not found");
  }
  return profile;
}

function isNotFound(error: unknown): boolean {
  return error instanceof UpstreamError && error.status === 404;
}
