import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Long enough to install an app first, short enough not to lie around. */
export const INVITE_TTL_MS = 30 * 60 * 1000;
/** One sent to somebody waits until they next look at their phone at home. */
export const PERSON_INVITE_TTL_MS = 3 * 24 * 60 * 60 * 1000;
/** Per device and sort: making another then drops a used one, or else its oldest. */
const MAX_INVITES = 20;

/**
 * A pass that signs in one new device, without a password or anyone approving
 * a code: as the person who made it (Churn's Mac app shows one as a QR code),
 * or as someone they invited by a link. Only the second sort outlives a
 * restart; the Mac app makes a new code by itself.
 */
export interface DeviceInvite {
  id: string;
  /** sha256 of the pass; the pass itself is never kept. */
  passHash: string;
  /** The device that made it, which alone may ask how the invite is doing.
   * Signed out, its invites stop working too. */
  madeBy: string;
  /** The profile it signs in as, when that isn't the person who made it. */
  personId?: string;
  expiresAt: number;
  /** Set as soon as a device uses it, so two at once can't both get in. */
  used: boolean;
  /** The device it signed in, once it has. */
  deviceName?: string;
}

export interface DeviceInviteStore {
  create(input: { madeBy: string; personId?: string }): { invite: DeviceInvite; pass: string };
  get(id: string): DeviceInvite | undefined;
  /** Uses up the invite with this pass, if there is one left to use. */
  take(pass: string): DeviceInvite | undefined;
  /** The device couldn't be signed in after all: the invite works again. */
  giveBack(invite: DeviceInvite): void;
  /** It signed this device in. */
  finish(invite: DeviceInvite, deviceName: string): void;
  /** Links sent to this person stop working. */
  revokeForPerson(personId: string): void;
}

export function createDeviceInviteStore(
  options: {
    now?: () => number;
    ttlMs?: number;
    personTtlMs?: number;
    /** Where invites sent to people are kept; in memory only without it. */
    stateDir?: string;
    onWarning?: (message: string) => void;
  } = {},
): DeviceInviteStore {
  const now = options.now ?? Date.now;
  const file = options.stateDir ? path.join(options.stateDir, "device-invites.json") : undefined;
  const invites = new Map<string, DeviceInvite>(load(file).map((invite) => [invite.id, invite]));

  function sweep(): void {
    for (const [id, invite] of invites) if (invite.expiresAt <= now()) invites.delete(id);
  }

  function save(): void {
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const kept = [...invites.values()].filter((invite) => invite.personId !== undefined);
      writeFileSync(`${file}.tmp`, JSON.stringify(kept), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      options.onWarning?.(`churn: could not keep invites: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    create({ madeBy, personId }) {
      sweep();
      // A link sent to the wrong person stops working once they get another.
      if (personId !== undefined) {
        for (const [id, one] of invites) if (one.personId === personId && !one.used) invites.delete(id);
      }
      const own = [...invites.values()].filter(
        (one) => one.madeBy === madeBy && (one.personId === undefined) === (personId === undefined),
      );
      if (own.length >= MAX_INVITES) invites.delete((own.find((one) => one.used) ?? own[0]!).id);
      const pass = randomBytes(24).toString("base64url");
      const ttlMs = personId === undefined
        ? options.ttlMs ?? INVITE_TTL_MS
        : options.personTtlMs ?? PERSON_INVITE_TTL_MS;
      const invite: DeviceInvite = {
        id: randomUUID(), passHash: hash(pass), madeBy, expiresAt: now() + ttlMs, used: false,
        ...(personId !== undefined ? { personId } : {}),
      };
      invites.set(invite.id, invite);
      if (personId !== undefined) save();
      return { invite, pass };
    },
    get(id) {
      sweep();
      return invites.get(id);
    },
    take(pass) {
      sweep();
      const wanted = hash(pass);
      const invite = [...invites.values()].find((one) => one.passHash === wanted);
      if (!invite || invite.used) return undefined;
      invite.used = true;
      // Before the device is signed in: a restart in between mustn't leave a
      // pass that works twice.
      if (invite.personId !== undefined) save();
      return invite;
    },
    giveBack(invite) {
      const replaced = invite.personId !== undefined &&
        [...invites.values()].some((one) => one !== invite && one.personId === invite.personId && !one.used);
      if (!invites.has(invite.id)) return;
      if (replaced) invites.delete(invite.id);
      else invite.used = false;
      if (invite.personId !== undefined) save();
    },
    finish(invite, deviceName) {
      invite.deviceName = deviceName;
      if (invite.personId !== undefined) save();
    },
    revokeForPerson(personId) {
      for (const [id, one] of invites) if (one.personId === personId) invites.delete(id);
      save();
    },
  };
}

function load(file: string | undefined): DeviceInvite[] {
  if (!file) return [];
  try {
    const kept: unknown = JSON.parse(readFileSync(file, "utf8"));
    // One cut short by the restart can't be used again, so it is gone.
    return Array.isArray(kept) ? kept.filter(isInvite).filter((one) => !one.used || one.deviceName !== undefined) : [];
  } catch {
    return [];
  }
}

function isInvite(value: unknown): value is DeviceInvite {
  const one = value as Partial<DeviceInvite> | null;
  return typeof one?.id === "string" && typeof one.passHash === "string" && typeof one.madeBy === "string" &&
    typeof one.personId === "string" && typeof one.expiresAt === "number" && typeof one.used === "boolean";
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
