import { randomBytes, randomUUID } from "node:crypto";

import type { FastifyInstance, FastifyRequest } from "fastify";

import {
  createLoginThrottle,
  isDeviceKind,
  requireAuth,
  requirePerson,
  sessionExpiresAt,
  type AuthContext,
  type ProfileRecord,
  type SessionRecord,
  type SessionStore,
} from "../auth.js";
import type { AppConfig } from "../config.js";
import { cleanDeviceName, isPairingCode, type Pairing, type PairingStore } from "../device-pairing.js";
import type { DeviceInviteStore } from "../device-invites.js";
import { ApiError, UpstreamError } from "../errors.js";
import { addPerson } from "../new-person.js";
import type {
  DeviceInviteResponse,
  DeviceInviteStatusResponse,
  DevicePeopleResponse,
  DevicePerson,
  PairedDevice,
  PairedDevicesResponse,
  PairingApproveResponse,
  PairingDetailsResponse,
  PairingPreviewResponse,
  PairingStartResponse,
  PairingStatusResponse,
  WaitingPairingsResponse,
} from "../types.js";
import { isStillAdmin } from "../still-admin.js";
import { createJellyfinClient } from "../upstream/jellyfin.js";

const POLL_INTERVAL_SECONDS = 3;
/** A device whose answer was lost on the way may collect its sign-in again. */
const COLLECT_AGAIN_MS = 60 * 1000;
/** Pairing starts per address in the throttle window, approved or not. */
const MAX_STARTS = 20;

/** What approving needs to know about the person's session. */
type Approver = Pick<SessionRecord, "user" | "accessToken" | "deviceId" | "kind" | "profileId">;

/**
 * Device pairing (`churn-6nfv`): a TV shows a code, someone signed in
 * approves it in the dashboard, and the TV gets a token of its own.
 *
 * A paired phone or Mac may approve too (never a TV): the Churn app lists the devices
 * waiting (`/api/tv/pairings/waiting`) and asks its person, after Face ID or
 * Touch ID, to allow one. It approves as that person, with its own session.
 *
 * The TV's Jellyfin session comes from Jellyfin's Quick Connect, authorized
 * as the person approving, so it is separate from theirs: signing out on the
 * phone leaves the TV signed in, and revoking the TV leaves the phone alone.
 *
 * An administrator may sign a device in as somebody else instead: the rest of
 * the household needs no password, only a name. Never as another administrator.
 */
export function registerPairingRoutes(
  app: FastifyInstance,
  config: AppConfig,
  deps: {
    store: SessionStore;
    pairings: PairingStore;
    invites: DeviceInviteStore;
    /** A device started pairing: tell phones that may approve it. */
    onWaiting?: (pairing: Pairing) => void;
  },
): void {
  const startThrottle = createLoginThrottle({ maxFailures: MAX_STARTS });
  const jellyfin = config.services.jellyfin;

  app.post<{ Body: unknown }>("/api/tv/pair/start", async (request, reply): Promise<PairingStartResponse> => {
    reply.header("cache-control", "no-store");
    const decision = startThrottle.check(request.ip);
    if (!decision.allowed) {
      reply.header("retry-after", String(decision.retryAfterSeconds ?? 60));
      throw new ApiError(429, "too_many_requests", "Too many pairing attempts. Try again later.");
    }
    startThrottle.recordFailure(request.ip);
    const body = request.body as { deviceName?: unknown; deviceKind?: unknown; askPhones?: unknown } | null;
    const deviceName = cleanDeviceName(body?.deviceName);
    // A TV unless it says otherwise; older TVs don't say.
    const deviceKind = body?.deviceKind === undefined ? "tv" : body.deviceKind;
    if (!isDeviceKind(deviceKind)) {
      throw new ApiError(400, "invalid_request", "deviceKind is tv, phone or computer");
    }
    if (body?.askPhones !== undefined && typeof body.askPhones !== "boolean") {
      throw new ApiError(400, "invalid_request", "askPhones is true or false");
    }
    if (!deviceName) {
      throw new ApiError(400, "invalid_request", "Give the device a name, such as \"Living Room TV\"");
    }
    if (!jellyfin.apiKey) {
      throw new ApiError(503, "jellyfin_unconfigured", "Jellyfin isn't set up yet");
    }

    const deviceId = `churn-tv-${randomUUID()}`;
    const client = createJellyfinClient(jellyfin, config.requestTimeoutMs, undefined, { deviceId, deviceName });
    let quickConnect;
    try {
      if (!(await client.isQuickConnectEnabled())) {
        throw quickConnectOff();
      }
      quickConnect = await client.initiateQuickConnect();
    } catch (error) {
      throw jellyfinError(error);
    }
    if (!quickConnect.Code || !quickConnect.Secret) {
      throw new ApiError(502, "jellyfin_invalid_response", "Jellyfin didn't start a Quick Connect sign-in");
    }
    const created = deps.pairings.create({
      deviceName,
      deviceKind,
      deviceId,
      quickConnectCode: quickConnect.Code,
      quickConnectSecret: quickConnect.Secret,
    });
    if (!created) {
      throw new ApiError(429, "too_many_requests", "Too many devices are waiting to pair. Try again in a few minutes.");
    }
    // A TV waits for someone. A phone or computer signs itself in with a
    // passkey, unless it asks to be signed in from its person's phone.
    if (deviceKind === "tv" || body?.askPhones === true) deps.onWaiting?.(created.pairing);
    return {
      code: created.pairing.code,
      pollToken: created.pollToken,
      expiresAt: new Date(created.pairing.expiresAt).toISOString(),
      approvePath: `/#/pair?code=${created.pairing.code}`,
      signInPath: `/#/sign-in-device?code=${created.pairing.code}`,
      pollIntervalSeconds: POLL_INTERVAL_SECONDS,
    };
  });

  app.get<{ Params: { code: string } }>(
    "/api/tv/pair/:code",
    async (request, reply): Promise<PairingStatusResponse> => {
      reply.header("cache-control", "no-store");
      const pollToken = request.headers["x-churn-pair-token"];
      const pairing =
        typeof pollToken === "string" ? deps.pairings.getForDevice(request.params.code, pollToken) : undefined;
      if (!pairing) throw notFound();
      if (pairing.status === "pending") return { status: "pending" };
      if (pairing.status === "denied" || !pairing.issued) {
        deps.pairings.delete(pairing.code);
        return { status: "denied" };
      }
      deps.pairings.collected(pairing, COLLECT_AGAIN_MS);
      return {
        status: "approved",
        token: pairing.issued.token,
        user: pairing.issued.user,
        expiresAt: new Date(pairing.issued.expiresAt).toISOString(),
      };
    },
  );

  // The device's own sign-in page shows which device it is signing in. It
  // holds the poll token, as the device does, but this only looks: unlike
  // polling, it never collects the token, so the device still gets it.
  app.get<{ Params: { code: string } }>(
    "/api/tv/pair/:code/preview",
    async (request, reply): Promise<PairingPreviewResponse> => {
      reply.header("cache-control", "no-store");
      const pollToken = request.headers["x-churn-pair-token"];
      const pairing =
        typeof pollToken === "string" ? deps.pairings.getForDevice(request.params.code, pollToken) : undefined;
      if (!pairing) throw notFound();
      return {
        deviceName: pairing.deviceName,
        status: pairing.status,
        expiresAt: new Date(pairing.expiresAt).toISOString(),
      };
    },
  );

  app.get<{ Params: { code: string } }>(
    "/api/tv/pair/:code/details",
    async (request, reply): Promise<PairingDetailsResponse> => {
      reply.header("cache-control", "no-store");
      requirePerson(request, DEVICES_REFUSAL);
      const pairing = findPairing(deps.pairings, request.params.code);
      return {
        code: pairing.code,
        deviceName: pairing.deviceName,
        status: pairing.status,
        expiresAt: new Date(pairing.expiresAt).toISOString(),
      };
    },
  );

  // Devices waiting to be signed in, for a signed-in app to offer to approve.
  // Not under /api/tv/pair/: a code goes there, and those paths are public.
  app.get("/api/tv/pairings/waiting", async (request, reply): Promise<WaitingPairingsResponse> => {
    reply.header("cache-control", "no-store");
    requireApprover(request);
    return {
      pairings: deps.pairings.listPending().map((pairing) => ({
        code: pairing.code,
        deviceName: pairing.deviceName,
        expiresAt: new Date(pairing.expiresAt).toISOString(),
      })),
    };
  });

  /** Who the device is for, when that isn't the person approving. */
  async function personFor(auth: AuthContext, body: unknown): Promise<ProfileRecord | undefined> {
    const personId = (body as { personId?: unknown } | null | undefined)?.personId;
    if (personId === undefined) return undefined;
    if (typeof personId !== "string") throw new ApiError(400, "invalid_request", "personId is a person's id");
    await requireHead(auth);
    const person = deps.store.getProfile(personId);
    if (!person) throw personGone();
    return person;
  }

  /** Signs the waiting device in as `person`, or else as `auth`'s person. */
  async function approve(
    auth: Approver,
    pairing: Pairing,
    stillSignedIn: () => boolean,
    person?: ProfileRecord,
  ): Promise<SessionRecord> {
    if (pairing.status !== "pending") throw alreadyDecided();
    const pin = person?.initialPin;
    const userId = person?.jellyfinUserId ?? auth.user.id;
    let accessToken: string;
    let user = auth.user;
    try {
      // Only the server's own key may authorize a code for somebody else.
      const authorizer = person
        ? createJellyfinClient(jellyfin, config.requestTimeoutMs)
        : createJellyfinClient(jellyfin, config.requestTimeoutMs, auth.accessToken, { deviceId: auth.deviceId });
      if (!(await authorizer.authorizeQuickConnect(pairing.quickConnectCode, userId))) {
        throw new ApiError(502, "pairing_failed", "Jellyfin didn't accept the pairing. Start again on the TV.");
      }
      const asDevice = createJellyfinClient(jellyfin, config.requestTimeoutMs, undefined, {
        deviceId: pairing.deviceId,
        deviceName: pairing.deviceName,
      });
      const result = await asDevice.authenticateWithQuickConnect(pairing.quickConnectSecret);
      if (!result.AccessToken || result.User?.Id !== userId) {
        throw new ApiError(502, "pairing_failed", "Jellyfin didn't sign the device in. Start again on the TV.");
      }
      if (person) {
        // Made an administrator in Jellyfin since: they sign in themselves.
        if (result.User.Policy?.IsAdministrator) {
          await asDevice.logout(result.AccessToken).catch(() => {});
          throw new ApiError(403, "forbidden", "Administrators sign in their own devices");
        }
        user = { id: userId, name: person.name, isAdmin: false };
      }
      accessToken = result.AccessToken;
    } catch (error) {
      throw jellyfinError(error);
    }

    // Jellyfin took a while. Approving twice at once: the first one wins. And
    // nobody signs a device in after being signed out, or once its code ran out.
    const current = person && deps.store.getProfile(person.id);
    const gone = person !== undefined && !current;
    // A new PIN signs its person out everywhere, so it stops this too.
    const lapsed = deps.pairings.get(pairing.code) !== pairing || !stillSignedIn() || current?.initialPin !== pin;
    if (gone || lapsed || pairing.status !== "pending") {
      await createJellyfinClient(jellyfin, config.requestTimeoutMs, accessToken, { deviceId: pairing.deviceId })
        .logout(accessToken).catch(() => {});
      if (gone) throw personGone();
      throw lapsed ? notFound() : alreadyDecided();
    }
    const session = deps.store.create(user, accessToken, {
      kind: "device",
      deviceId: pairing.deviceId,
      deviceName: pairing.deviceName,
      deviceKind: pairing.deviceKind,
      // Revoking the approving device revokes this one too.
      ...(auth.kind === "device" ? { approvedBy: auth.deviceId } : {}),
      ...(person ? { profileId: person.id } : auth.profileId ? { profileId: auth.profileId } : {}),
    });
    pairing.status = "approved";
    pairing.issued = {
      token: session.cookieValue,
      user,
      expiresAt: sessionExpiresAt(session.record, deps.store.ttlFor(session.record)),
    };
    return session.record;
  }

  /** Only whoever runs this Churn signs devices in as somebody else. */
  async function requireHead(auth: AuthContext): Promise<void> {
    if (!auth.user.isAdmin || (auth.kind === "device" && !(await isStillAdmin(config, auth.user.id)))) {
      throw new ApiError(403, "forbidden", "Only the person who set Churn up can sign in other people");
    }
  }

  // The rest of the household, for whoever set Churn up to sign devices in for.
  app.get("/api/tv/people", async (request, reply): Promise<DevicePeopleResponse> => {
    reply.header("cache-control", "no-store");
    await requireHead(requireApprover(request));
    return { people: deps.store.listProfiles().map(devicePerson) };
  });

  // Someone new, with only a name. They get a password nobody knows; an
  // administrator can give them a PIN, should they want to use a browser.
  app.post<{ Body: unknown }>("/api/tv/people", async (request, reply): Promise<DevicePerson> => {
    reply.header("cache-control", "no-store");
    await requireHead(requireApprover(request));
    const name = (request.body as { name?: unknown } | null)?.name;
    if (typeof name !== "string") throw new ApiError(400, "invalid_request", "A name is required");
    const person = await addPerson(config, deps.store, {
      name, password: randomBytes(24).toString("base64url"), initialPin: null,
    });
    return devicePerson(person);
  });

  app.post<{ Params: { code: string }; Body: unknown }>(
    "/api/tv/pair/:code/approve",
    async (request, reply): Promise<PairingApproveResponse> => {
      reply.header("cache-control", "no-store");
      // A person in the dashboard, or a paired phone or Mac signing in a TV.
      const auth = requireApprover(request);
      const person = await personFor(auth, request.body);
      const record = await approve(
        auth,
        findPairing(deps.pairings, request.params.code),
        () => deps.store.get(auth.sessionId) !== undefined,
        person,
      );
      return { status: "approved", device: deviceSummary(record) };
    },
  );

  // An invite is an approval given ahead of time, for one device.
  app.post<{ Body: unknown }>("/api/tv/invites", async (request, reply): Promise<DeviceInviteResponse> => {
    reply.header("cache-control", "no-store");
    const auth = requireApprover(request);
    const person = await personFor(auth, request.body);
    const { invite, pass } = deps.invites.create({
      madeBy: auth.deviceId,
      ...(person ? { personId: person.id } : {}),
    });
    return {
      id: invite.id,
      pass,
      // In the fragment, which browsers never send anywhere.
      path: `/#/get?pass=${pass}${person ? `&for=${encodeURIComponent(person.name)}` : ""}`,
      expiresAt: new Date(invite.expiresAt).toISOString(),
    };
  });

  app.get<{ Params: { id: string } }>(
    "/api/tv/invites/:id",
    async (request, reply): Promise<DeviceInviteStatusResponse> => {
      reply.header("cache-control", "no-store");
      const auth = requireApprover(request);
      const invite = deps.invites.get(request.params.id);
      if (!invite || invite.madeBy !== auth.deviceId) throw inviteGone();
      return invite.deviceName ? { status: "used", deviceName: invite.deviceName } : { status: "waiting" };
    },
  );

  app.post<{ Params: { code: string }; Body: unknown }>(
    "/api/tv/pair/:code/use-invite",
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const pollToken = request.headers["x-churn-pair-token"];
      const pairing =
        typeof pollToken === "string" ? deps.pairings.getForDevice(request.params.code, pollToken) : undefined;
      if (!pairing) throw notFound();
      if (pairing.status !== "pending") throw alreadyDecided();
      const pass = (request.body as { pass?: unknown } | null)?.pass;
      const invite = typeof pass === "string" ? deps.invites.take(pass) : undefined;
      if (!invite) throw inviteGone();
      try {
        const inviter = deps.store.getByDevice(invite.madeBy);
        if (!inviter) throw inviteGone();
        const person = invite.personId === undefined ? undefined : deps.store.getProfile(invite.personId);
        if (invite.personId !== undefined && !person) throw inviteGone();
        // It waited days, perhaps: they may not run this Churn any more.
        if (person && !(await isStillAdmin(config, inviter.user.id))) throw inviteGone();
        // A new PIN stops a link, even one being used while Jellyfin answered.
        if (person && !deps.invites.get(invite.id)) throw inviteGone();
        await approve(inviter, pairing, () => deps.store.getByDevice(invite.madeBy) === inviter, person);
      } catch (error) {
        deps.invites.giveBack(invite);
        throw error;
      }
      deps.invites.finish(invite, pairing.deviceName);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { code: string } }>("/api/tv/pair/:code/deny", async (request, reply) => {
    reply.header("cache-control", "no-store");
    requireApprover(request);
    const pairing = findPairing(deps.pairings, request.params.code);
    if (pairing.status !== "pending") throw alreadyDecided();
    pairing.status = "denied";
    return reply.code(204).send();
  });

  app.get("/api/tv/devices", async (request, reply): Promise<PairedDevicesResponse> => {
    reply.header("cache-control", "no-store");
    const auth = requirePerson(request, DEVICES_REFUSAL);
    const devices = deps.store
      .listDevices()
      .filter((record) => auth.user.isAdmin || record.user.id === auth.user.id)
      .map(deviceSummary);
    return { devices };
  });

  app.delete<{ Params: { id: string } }>("/api/tv/devices/:id", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requirePerson(request, DEVICES_REFUSAL);
    const target = deps.store.listDevices().find((record) => record.deviceId === request.params.id);
    if (!target || (!auth.user.isAdmin && target.user.id !== auth.user.id)) {
      throw new ApiError(404, "device_not_found", "No such paired device");
    }
    // The device, and every device it signed in, and so on.
    const revoked: SessionRecord[] = [];
    const queue = [target.deviceId];
    while (queue.length > 0) {
      const record = deps.store.destroyDevice(queue.shift()!);
      if (!record) continue;
      revoked.push(record);
      for (const signedIn of deps.store.listDevices()) {
        if (signedIn.approvedBy === record.deviceId) queue.push(signedIn.deviceId);
      }
    }
    for (const record of revoked) {
      try {
        await createJellyfinClient(jellyfin, config.requestTimeoutMs, record.accessToken, {
          deviceId: record.deviceId,
        }).logout(record.accessToken);
      } catch {
        // Revoking in churn must not depend on Jellyfin being reachable.
      }
    }
    return reply.code(204).send();
  });
}

/**
 * Signs in other devices: a person in the dashboard, or a paired phone or
 * computer. A TV can't, and neither can a device paired before Churn asked
 * what sort it was.
 */
function requireApprover(request: FastifyRequest): AuthContext {
  const auth = requireAuth(request);
  if (auth.kind === "device" && auth.deviceKind !== "phone" && auth.deviceKind !== "computer") {
    throw new ApiError(403, "forbidden", "Sign in other devices from a phone, a computer or the dashboard");
  }
  return auth;
}

function devicePerson(person: ProfileRecord): DevicePerson {
  return { id: person.id, name: person.name };
}

/** Paired devices are listed and revoked by people, never by a paired device. */
const DEVICES_REFUSAL = "Pair and manage devices from the dashboard, not from a paired device";

function findPairing(pairings: PairingStore, code: string): Pairing {
  const pairing = isPairingCode(code) ? pairings.get(code) : undefined;
  if (!pairing) throw notFound();
  return pairing;
}

function deviceSummary(record: SessionRecord): PairedDevice {
  return {
    id: record.deviceId,
    name: record.deviceName ?? "Paired device",
    user: { id: record.user.id, name: record.user.name },
    pairedAt: new Date(record.createdAt).toISOString(),
    lastSeenAt: new Date(record.lastSeenAt).toISOString(),
  };
}

function personGone(): ApiError {
  return new ApiError(404, "person_not_found", "That person isn't in this Churn any more.");
}

function inviteGone(): ApiError {
  return new ApiError(404, "invite_not_found", "That code has been used or has expired. Get a new one from your Mac.");
}

function notFound(): ApiError {
  return new ApiError(404, "pairing_not_found", "That code can't be used any more. Start again on the device you're signing in.");
}

function alreadyDecided(): ApiError {
  return new ApiError(409, "pairing_already_decided", "That device has already been approved or denied.");
}

function quickConnectOff(): ApiError {
  return new ApiError(
    409,
    "quick_connect_disabled",
    "Turn on Quick Connect in Jellyfin (Dashboard → General) to pair devices.",
  );
}

function jellyfinError(error: unknown): unknown {
  if (error instanceof ApiError) return error;
  if (error instanceof UpstreamError) {
    if (error.status === 401 || error.status === 403) return quickConnectOff();
    return new ApiError(502, "jellyfin_unreachable", error.message);
  }
  return error;
}
