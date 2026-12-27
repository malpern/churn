import { createHash, randomBytes, randomUUID } from "node:crypto";

/** Long enough to install an app first, short enough not to lie around. */
export const INVITE_TTL_MS = 30 * 60 * 1000;
/** Per session: making another then drops a used one, or else its oldest. */
const MAX_INVITES = 20;

/**
 * A pass that signs in one new device as the person who made it, without a
 * password or anyone approving a code. Churn's Mac app shows one as a QR code.
 * Kept in memory: after a restart, a new one is made.
 */
export interface DeviceInvite {
  id: string;
  /** sha256 of the pass; the pass itself is never kept. */
  passHash: string;
  /** The session that made it. Signed out, its invites stop working too. */
  sessionId: string;
  /** That session's device, which alone may ask how the invite is doing. */
  madeBy: string;
  expiresAt: number;
  /** Set as soon as a device uses it, so two at once can't both get in. */
  used: boolean;
  /** The device it signed in, once it has. */
  deviceName?: string;
}

export interface DeviceInviteStore {
  create(input: { sessionId: string; madeBy: string }): { invite: DeviceInvite; pass: string };
  get(id: string): DeviceInvite | undefined;
  /** Uses up the invite with this pass, if there is one left to use. */
  take(pass: string): DeviceInvite | undefined;
  /** The device couldn't be signed in after all: the invite works again. */
  giveBack(invite: DeviceInvite): void;
}

export function createDeviceInviteStore(options: { now?: () => number; ttlMs?: number } = {}): DeviceInviteStore {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? INVITE_TTL_MS;
  const invites = new Map<string, DeviceInvite>();

  function sweep(): void {
    for (const [id, invite] of invites) if (invite.expiresAt <= now()) invites.delete(id);
  }

  return {
    create({ sessionId, madeBy }) {
      sweep();
      const own = [...invites.values()].filter((one) => one.sessionId === sessionId);
      if (own.length >= MAX_INVITES) invites.delete((own.find((one) => one.used) ?? own[0]!).id);
      const pass = randomBytes(24).toString("base64url");
      const invite: DeviceInvite = {
        id: randomUUID(), passHash: hash(pass), sessionId, madeBy, expiresAt: now() + ttlMs, used: false,
      };
      invites.set(invite.id, invite);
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
      return invite;
    },
    giveBack(invite) {
      invite.used = false;
    },
  };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
