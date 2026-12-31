import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, appendFileSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ApnsEnvironment, ApnsSender } from "./apns.js";
import { tokenTail } from "./live-activity-push.js";
import { ApiError } from "./errors.js";
import type { DeviceKind } from "./types.js";

/**
 * Sign-in alerts: a paired iPhone hands Churn its APNs device token, and
 * when a TV starts signing in Churn sends it "Sign in Living Room TV?", so
 * the person can allow it from the Lock Screen without having the app open.
 * Only phones and computers register (they are the devices that may approve).
 */

export interface SignInAlertRegistration {
  /** The signed-in device's id. */
  deviceId: string;
  /** Its APNs device token, lowercase hex. */
  token: string;
  environment: ApnsEnvironment;
  bundleId: string;
  registeredAt: number;
  generation?: string;
  ownerId?: string;
  /** Churn Home on Mac handles nearby TV pairing without remote prompts. */
  vpnOnly?: boolean;
  /** It also wants to hear when something is ready to watch (ready-alerts.ts). */
  ready?: boolean;
}

export function sameRegistration(current: SignInAlertRegistration | undefined, sent: SignInAlertRegistration): boolean {
  return current?.token === sent.token && current.generation === sent.generation && current.environment === sent.environment &&
    current.bundleId === sent.bundleId && current.registeredAt === sent.registeredAt &&
    current.ready === sent.ready && current.vpnOnly === sent.vpnOnly;
}

const STORE_FILE = "sign-in-alerts.json";
/** Reasons APNs gives for a token that will never work again. */
const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken", "Unregistered"]);

function isRegistration(value: unknown): value is SignInAlertRegistration {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.deviceId === "string" &&
    typeof record.token === "string" &&
    (record.environment === "development" || record.environment === "production") &&
    typeof record.bundleId === "string" &&
    typeof record.registeredAt === "number"
  );
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** One registration per device, persisted 0600 in the state directory. */
export function createSignInAlertStore(options: { stateDir: string; guardRestarts?:boolean; onRecoveryRequired?:(message:string)=>void; oldestPairing?:()=>number; now?:()=>number; bindingLimits?: {account:number; total:number}; syncDirectory?: typeof syncDirectory; pairedAt?: (id:string) => number | undefined; ownerOf?: (id: string) => string | undefined; onWarning?: (message: string) => void }) {
  const file = path.join(options.stateDir, STORE_FILE);
  const revoked = file + ".revoked";
  // The APNs address identifies this installation. Use server-issued
  // pairing times, never arrival order. Keep the high water mark after
  // a token rotates or unregisters so a delayed request cannot reclaim it.
  type Binding = { destination: string; owner: string; paired: number; device?: string };
  const bindings = new Map<string, Binding>();
  function loadBinding(entry:unknown) {
    if (!entry || typeof entry !== "object" || !("destination" in entry)) return false;
    if (typeof entry.destination !== "string" || !("owner" in entry) || typeof entry.owner !== "string" ||
        !("paired" in entry) || typeof entry.paired !== "number") throw new Error("Invalid alert binding");
    const current = bindings.get(entry.destination);
    if (current && current.paired === entry.paired && current.owner !== entry.owner) {
      bindings.set(entry.destination,{destination:entry.destination,owner:"",paired:entry.paired});
      return true;
    }
    if (!current || current.paired < entry.paired) bindings.set(entry.destination, entry as Binding);
    return true;
  }
  const legacy = new Set<string>();
  const running = file + ".running";
  let available = true;
  let uncertain = false;
  let interrupted = false;
  if (options.guardRestarts) {
    // Establish the barrier while storage is healthy, before any handoff.
    try {
      try { writeFileSync(running,"",{flag:"wx",mode:0o600,flush:true}); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        interrupted = true;
      }
      syncDirectory(options.stateDir);
    } catch {
      throw new Error("sign-in alerts: cannot establish restart protection");
    }
  }
  let records = new Map<string, SignInAlertRegistration>();
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(saved)) throw new Error("not a list");
    for (const entry of saved) loadBinding(entry);
    records = new Map(saved.filter(isRegistration).map((record) => [record.deviceId, record]));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      available = false;
      options.onWarning?.(`sign-in alerts: ignoring unreadable ${file}: ${(error as Error).message}`);
    }
  }

  // A journal exists before any handoff. Appending can still work when
  // storage will no longer allow the replacement file to be created.
  if (options.ownerOf) {
    try {
      let journal = "";
      try {
        journal = readFileSync(revoked, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        writeFileSync(revoked, "", {mode:0o600, flag:"wx", flush:true});
        syncDirectory(options.stateDir);
      }
      for (const line of journal.split("\n")) {
        if (!line) continue;
        const entry:unknown = JSON.parse(line);
        if (loadBinding(entry)) continue;
        if (typeof entry === "string") {
          legacy.add(entry);
          records.delete(entry);
          continue;
        }
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
            (entry[1] !== null && typeof entry[1] !== "string")) throw new Error("Invalid alert revocation");
        if ((records.get(entry[0])?.generation ?? null) === entry[1]) records.delete(entry[0]);
      }
    } catch {
      available = false;
      records.clear();
      options.onWarning?.("sign-in alerts: unable to verify registration revocations");
    }
  }

  function persist(): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify([...records.values(), ...bindings.values()]), { mode: 0o600, flag: "wx", flush:true });
      renameSync(temp, file);
      if (options.ownerOf) {
        try {
          // If the rename is lost on reboot, the journal must still
          // disqualify the old owner in the previous snapshot.
          (options.syncDirectory ?? syncDirectory)(options.stateDir);
        } catch (error) {
          // The new snapshot is visible but may not survive a restart.
          // Neither version is safe to use until the store is reopened.
          available = false;
          records.clear();
          throw error;
        }
        try {
          writeFileSync(revoked, "", {mode:0o600, flush:true});
          legacy.clear();
        }
        catch { options.onWarning?.("sign-in alerts: could not compact revocations"); }
      }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  const address = (r: SignInAlertRegistration) => JSON.stringify([r.token.toLowerCase(), r.environment, r.bundleId]);
  const destinationOf = (r: SignInAlertRegistration) => createHash("sha256").update(address(r)).digest("hex");
  function bind(record: SignInAlertRegistration, owner: string, migration = false) {
    if (!options.pairedAt) return;
    const paired = options.pairedAt(record.deviceId);
    if (paired === undefined) throw new Error("Expired alert registration");
    const destination = destinationOf(record);
    const last = bindings.get(destination);
    if (last && paired <= last.paired) {
      const conflict = last.owner !== owner || (last.device && last.device !== record.deviceId);
      if (paired === last.paired && conflict) {
        // Tied legacy sessions have no trustworthy winner. Require a fresh pairing.
        const quarantine = {destination,owner:"",paired};
        bindings.set(destination,quarantine);
        if (!migration) return quarantine;
      }
      if (paired < last.paired || conflict) throw new ApiError(409,"older_pairing","Alert registration from older pairing");
      return;
    }
    // Never evict a live destination to make room. Ownership changes
    // at an existing address must still displace the previous viewer.
    if (!last) {
      const limits = options.bindingLimits ?? {account:1024,total:32768};
      const full = () => bindings.size >= limits.total || [...bindings.values()].filter(b => b.owner === owner).length >= limits.account;
      if (full() && !migration && options.ownerOf) {
        // No older session may still be able to reclaim a retired address.
        const cutoff = Math.min((options.now ?? Date.now)() - 90*86400000,
          options.oldestPairing?.() ?? -Infinity);
        const active = new Set([...records.values()].map(destinationOf));
        for (const [key,b] of bindings) {
          if (b.device && b.paired < cutoff && !active.has(key) && !options.ownerOf(b.device)) bindings.delete(key);
        }
      }
      if (full()) {
        throw new ApiError(429,"alert_limit","Alert destination limit reached");
      }
    }
    const binding = {destination,owner,paired,device:record.deviceId};
    bindings.set(destination,binding);
    return binding;
  }
  const ownerOf = options.ownerOf;
  if (ownerOf) {
    // An expired legacy session has no verified owner. Only a recorded
    // match can disambiguate it from a different account on this phone.
    const previousCount = records.size;
    const owners = new Map<string, string | undefined>();
    const expired = new Map<string,string>();
    const proven = new Map(bindings);
    for (const record of records.values()) {
      const key = address(record);
      const active = ownerOf(record.deviceId);
      const owner = record.ownerId ?? active;
      if (!active || owner !== active) {
        const destination = destinationOf(record);
        if (options.pairedAt && (!owner || proven.get(destination)?.device !== record.deviceId)) {
          expired.set(key,destination);
        }
        records.delete(record.deviceId);
      }
      else {
        // Preserve ordering even if the cleanup below quarantines all senders.
        try { bind(record,active,true); }
        catch { records.delete(record.deviceId); }
      }
      owners.set(key, owners.has(key) && owners.get(key) !== owner ? undefined : owner);
    }
    for (const [key,destination] of expired) {
      // An expired legacy record has no trusted pairing time. Even a
      // stored user ID does not prove which conflicting account came last.
      if (owners.get(key) && bindings.get(destination)?.owner === owners.get(key)) continue;
      const paired = Math.max((options.now ?? Date.now)(), bindings.get(destination)?.paired ?? 0);
      bindings.set(destination,{destination,owner:"",paired});
    }
    for (const record of records.values()) {
      const owner = owners.get(address(record));
      if (!owner) records.delete(record.deviceId);
      else {
        try { bind(record,owner); }
        catch { records.delete(record.deviceId); }
      }
    }
    if (interrupted && records.size) {
      // Both journal and snapshot can fail together, leaving a consistent
      // but stale snapshot. Retain binding history, never trust an old token.
      // Product policy: suspend ALL three, including VPN warnings, until
      // each app reopens. A completely read-only filesystem leaves no
      // reliable indication of which account or address was switching.
      (options.onRecoveryRequired ?? options.onWarning)?.(
        `Unclean shutdown. Sign-in, ready and VPN alerts paused for ${records.size} devices. Reopen Churn on each device to restore alerts.`
      );
    }
    if (!available || interrupted) records.clear();
    if (available && (interrupted || records.size !== previousCount)) {
      try { persist(); }
      catch {
        uncertain = true;
        options.onWarning?.("sign-in alerts: could not save registration cleanup");
      }
    }
  }

  return {
    close(): void {
      // Never remove the barrier after a failed transfer. Reopening the
      // app will register it again. Keep verified pairing order across boots.
      if (!options.guardRestarts || !available) return;
      available = false;
      records.clear();
      if (uncertain) return;
      try {
        rmSync(running);
        syncDirectory(options.stateDir);
      } catch { options.onWarning?.("sign-in alerts: clean shutdown marker unavailable"); }
    },
    get: (deviceId: string) => records.get(deviceId),
    list: () => [...records.values()],
    /** Adds or replaces the device's registration. */
    put(record: SignInAlertRegistration): void {
      if (!available) throw new Error("Alert registrations unavailable");
      if (legacy.has(record.deviceId)) {
        persist();
        if (legacy.has(record.deviceId)) throw new Error("Alert registrations unavailable");
      }
      const before = records;
      const next = new Map(records);
      let binding: Binding | undefined;
      if (ownerOf) {
        const owner = ownerOf(record.deviceId);
        if (!owner) throw new Error("Expired alert registration");
        binding = bind(record, owner);
        record = { ...record, ownerId: owner, generation: record.generation ?? randomUUID() };
        for (const prior of records.values()) {
          if (address(prior) === address(record) && (ownerOf(prior.deviceId) !== owner || (options.pairedAt && prior.deviceId !== record.deviceId))) next.delete(prior.deviceId);
        }
      }
      const displaced = [...before.keys()].filter(id => !next.has(id));
      if (binding || displaced.length) {
        records = new Map(next);
        try {
          appendFileSync(revoked, (binding ? JSON.stringify(binding)+"\n" : "") + displaced.map(id => JSON.stringify([id, before.get(id)?.generation ?? null]) + "\n").join(""), {mode:0o600, flush:true});
        } catch (error) {
          uncertain = true;
          // The journal may be read-only while atomic replacement still works.
          persist();
          throw error;
        }
      }
      if (binding?.owner === "") {
        persist();
        throw new ApiError(409,"older_pairing","Alert registration from older pairing");
      }
      next.set(record.deviceId, record);
      records = next;
      try {
        persist();
      } catch (error) {
        uncertain = true;
        if (available) records = new Map([...before].filter(([id]) => !displaced.includes(id)));
        throw error;
      }
    },
    remove(deviceId: string): boolean {
      if (!available) throw new Error("Alert registrations unavailable");
      const existing = records.get(deviceId);
      if (!existing) return false;
      records.delete(deviceId);
      try {
        persist();
      } catch (error) {
        uncertain = true;
        if (available) records.set(deviceId, existing);
        throw error;
      }
      return true;
    },
  };
}

export type SignInAlertStore = ReturnType<typeof createSignInAlertStore>;

export interface SignInAlertSenderOptions {
  store: SignInAlertStore;
  sender: ApnsSender;
  /** Whose device this is, if it is still signed in and may approve; others are skipped and forgotten. */
  approver: (deviceId: string) => { id?: string; name: string; isAdmin: boolean } | undefined;
  /** Called when APNs rejects the provider token, so it is signed again. */
  onProviderTokenRejected?: () => void;
  log?: { info: (message: string) => void; warn: (message: string) => void };
  /**
   * At most this many alerts in this window, across every pairing. Starting
   * a pairing needs no sign-in, so this keeps anyone who can reach Churn
   * from buzzing every phone over and over. Default: 3 a minute.
   */
  limit?: { alerts: number; perMs: number };
  now?: () => number;
}

/** Sends "Sign in <device>?" to every registered phone that may approve it. */
export function createSignInAlertSender(options: SignInAlertSenderOptions) {
  const { store, sender } = options;
  const log = options.log ?? { info: () => {}, warn: () => {} };
  const limit = options.limit ?? { alerts: 3, perMs: 60_000 };
  const now = options.now ?? Date.now;
  let sentAt: number[] = [];

  return {
    async deviceWaiting(pairing: { code: string; deviceName: string; expiresAt: number; deviceKind: DeviceKind }): Promise<void> {
      const records = store.list().filter((record) => !record.vpnOnly);
      if (records.length === 0) return;
      const at = now();
      sentAt = sentAt.filter((time) => at - time < limit.perMs);
      if (sentAt.length >= limit.alerts) {
        log.warn(`sign-in alerts: not alerting for ${pairing.code}; ${limit.alerts} sent in the last ${limit.perMs / 1000}s`);
        return;
      }
      sentAt.push(at);
      await Promise.all(
        records.map(async (record) => {
          const approver = options.approver(record.deviceId);
          if (!approver) {
            store.remove(record.deviceId);
            return;
          }
          // The alert's own Sign In button signs it in as whoever taps. Whoever
          // runs Churn says who a phone or computer is for, in the app: as
          // theirs, it could sign in others and change connections.
          const chooses = approver.isAdmin && pairing.deviceKind !== "tv";
          const screen = pairing.deviceKind === "tv" ? "TV" : "screen";
          try {
            const result = await sender.send({
              environment: record.environment,
              token: record.token,
              headers: {
                "apns-push-type": "alert",
                "apns-topic": record.bundleId,
                "apns-priority": "10",
                // Useless once the code has expired; one alert per code.
                "apns-expiration": String(Math.floor(pairing.expiresAt / 1000)),
                "apns-collapse-id": `churn-sign-in-${pairing.code}`,
              },
              payload: {
                aps: {
                  alert: {
                    title: `Sign in ${pairing.deviceName}?`,
                    // The name is whatever the device says; the code on the screen is what counts.
                    body: chooses
                      ? `If its screen shows the code ${pairing.code}, open Churn to say who it's for.`
                      : `Allow it only if your ${screen} shows the code ${pairing.code}. It will sign in as ${approver.name}.`,
                  },
                  sound: "default",
                  "thread-id": "churn-sign-in",
                  // The app's Sign In and Don't Allow buttons, which need the phone unlocked.
                  ...(chooses ? {} : { category: "CHURN_SIGN_IN" }),
                },
                churnSignIn: { userId: approver.id, code: pairing.code, deviceName: pairing.deviceName },
              },
            });
            if (result.status >= 200 && result.status < 300) return;
            if (result.status === 410 || (result.status === 400 && DEAD_TOKEN_REASONS.has(result.reason ?? ""))) {
              log.info(`sign-in alerts: token ${tokenTail(record.token)} is gone (${result.reason ?? result.status}); forgetting it`);
              if (sameRegistration(store.get(record.deviceId), record)) store.remove(record.deviceId);
              return;
            }
            if (result.status === 403 && (result.reason === "ExpiredProviderToken" || result.reason === "InvalidProviderToken")) {
              options.onProviderTokenRejected?.();
            }
            log.warn(`sign-in alerts: APNs refused ${tokenTail(record.token)}: ${result.status} ${result.reason ?? ""}`);
          } catch (error) {
            log.warn(`sign-in alerts: push to ${tokenTail(record.token)} failed: ${(error as Error).message}`);
          }
        }),
      );
    },
  };
}

export type SignInAlertSender = ReturnType<typeof createSignInAlertSender>;
