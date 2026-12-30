import { createHash, randomUUID } from "node:crypto";
import { openSync, fsyncSync, closeSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { notDispatched, type ApnsSender } from "./apns.js";
import { ApiError } from "./errors.js";
import { tokenTail } from "./live-activity-push.js";
import { summaryKey } from "./live-activity-summary.js";
import { sameRegistration, type SignInAlertRegistration, type SignInAlertStore } from "./sign-in-alerts.js";
import type { ActivityResponse, LibraryItem } from "./types.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Tells phones and computers what is ready to watch; undefined without an APNs key. */
    readyAlerts: ReadyAlerts | undefined;
  }
}

/**
 * "Dune: ready to watch", sent to paired phones and computers when a download
 * reaches the library.
 *
 * An app that is running says so itself, with the poster, and claims the title
 * first (`claim`), so nobody hears about it twice. A push waits a little for
 * that. A person is only told about titles their own library shows.
 */

const STORE_FILE = "ready-alerts.json";
export const READY_CHECK_MS = 30_000;
/** How long a running app has to claim a title; it looks every 20 seconds. */
const CLAIM_MS = 45_000;
/** Importing normally takes seconds, so look often at first, then now and then. */
const OFTEN_MS = 30 * 60_000;
const SELDOM_MS = 10 * 60_000;
/** After this a download that left the list was cancelled, not imported. */
const GIVE_UP_MS = 24 * 60 * 60_000;
/** An app keeps a title it is waiting for this long, so may claim it this late. */
const REMEMBER_MS = 30 * 24 * 60 * 60_000;
/** Nobody wants to hear on Tuesday what was ready on Sunday. */
const EXPIRES_MS = 12 * 60 * 60_000;
const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken", "Unregistered"]);

// One accepted push per check for at most the pending window.
const MAX_DESTINATIONS = Math.ceil(GIVE_UP_MS / READY_CHECK_MS) + 1;

interface Pending {
  announced?: boolean;
  title: string;
  /** When it left the downloads, Unix ms; unset while downloading. */
  leftAt?: number;
  lastLook?: number;
  /** What each person's library had when the download began: when the title was last added to, or null. */
  before: Record<string, string | null>;
  /** When each person's library first had it, Unix ms. */
  readyAt: Record<string, number>;
}

interface Decision { deviceId: string; at: number; granted: boolean }

// Numeric entries are local claims or deliveries from before destination tracking.
type DestinationReceipt = { dispatching?: boolean; at: number; local: boolean; kind?: string; overflow?: true | string[] };
type Delivery = number | { at: number; destinations: string[]; local?: boolean };

function destination(record: SignInAlertRegistration): string {
  return createHash("sha256").update(JSON.stringify([record.token, record.environment, record.bundleId])).digest("hex");
}

interface State {
  pending: Record<string, Pending>;
  /** Title key, then device id: when that device was told, Unix ms. */
  told: Record<string, Record<string, Delivery>>;
  waiting?: Record<string, number>;
  decisions?: Record<string, Decision>;
  accepted?: Record<string, Record<string, DestinationReceipt>>;
}

export interface ReadyDevice {
  deviceId: string;
  deviceKind?: string;
  userId: string;
  accessToken: string;
}

export interface ReadyAlertsOptions {
  syncDirectory?: (directory:string)=>void;
  sessionOwners?: () => Map<string, string>;
  decisionLimits?: { device: number; account?: number; total: number; destinations?: number };
  stateDir: string;
  store: SignInAlertStore;
  sender: ApnsSender;
  /** Everything signed in now. */
  devices: () => ReadyDevice[];
  activity: () => Promise<ActivityResponse>;
  /** One person's library, as that person sees it. */
  library: (device: ReadyDevice) => Promise<LibraryItem[]>;
  onProviderTokenRejected?: () => void;
  now?: () => number;
  log?: { info: (message: string) => void; warn: (message: string) => void };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function libraryKey(item: LibraryItem): string | undefined {
  const id = item.type === "Movie" ? item.tmdbId : item.tvdbId;
  return id === undefined ? undefined : `${item.type === "Movie" ? "movie" : "series"}:${id}`;
}

export function createReadyAlerts(options: ReadyAlertsOptions) {
  const { store, sender } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? { info: () => {}, warn: () => {} };
  const file = path.join(options.stateDir, STORE_FILE);
  const pending = new Map<string, Pending>();
  const told = new Map<string, Map<string, Delivery>>();
  const accepted = new Map<string, Map<string, DestinationReceipt>>();
  const waiting = new Map<string, number>();
  const decisions = new Map<string, Decision>();
  let historyAvailable = true;
  const reservedDevices = new Map<string, string[]>();
  const reserved = new Map<string, string>();
  const sending = new Map<string,{at:number; recipients: SignInAlertRegistration[]; overflow:Set<string>; owner:string; key:string; guarded:Set<string>}>();
  const observeRegistration = new Set<(owners: Map<string,string>) => void>();
  let saved = "";
  let running: Promise<void> | undefined;

  let readHistory = false;
  try {
    saved = readFileSync(file, "utf8");
    readHistory = true;
    const state: unknown = JSON.parse(saved);
    if (!isObject(state) || !isObject(state.pending) || !isObject(state.told)) throw new Error("not a record");
    for (const [key, value] of Object.entries(state.pending)) {
      if (isObject(value) && typeof value.title === "string" && isObject(value.before) && isObject(value.readyAt) &&
          Object.values(value.before).every(entry => entry === null || typeof entry === "string") &&
          Object.values(value.readyAt).every(Number.isFinite) &&
          (value.announced === undefined || typeof value.announced === "boolean") &&
          (value.leftAt === undefined || Number.isFinite(value.leftAt)) &&
          (value.lastLook === undefined || Number.isFinite(value.lastLook))) {
        pending.set(key, value as unknown as Pending);
      } else throw new Error("invalid pending title");
    }
    for (const [key, value] of Object.entries(state.told)) {
      if (!isObject(value)) throw new Error("invalid delivery record");
      const times = new Map<string, Delivery>();
      for (const [device, time] of Object.entries(value)) {
        if (typeof time === "number" && Number.isFinite(time)) times.set(device, time);
        else if (isObject(time) && typeof time.at === "number" && Number.isFinite(time.at) &&
            Array.isArray(time.destinations) && time.destinations.length > 0 && time.destinations.length <= MAX_DESTINATIONS &&
            time.destinations.every(d => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) {
          times.set(device, { at: time.at, destinations: time.destinations, ...(time.local === true ? { local: true } : {}) });
        } else throw new Error("invalid delivery timestamp");
      }
      told.set(key, times);
    }
    if (state.accepted !== undefined) {
      if (!isObject(state.accepted)) throw new Error("invalid destination history");
      for (const [key, entries] of Object.entries(state.accepted)) {
        if (!isObject(entries)) throw new Error("invalid destination entry");
        const times = new Map<string, DestinationReceipt>();
        for (const [address, raw] of Object.entries(entries)) {
          const at = isObject(raw) ? raw.at : raw;
          const local = isObject(raw) && raw.local === true;
          if (!/^[a-f0-9]{128}$/.test(address) || typeof at !== "number" || !Number.isFinite(at)) throw new Error("invalid destination receipt");
          if (now() - at <= REMEMBER_MS) times.set(address, { at, local,
            ...(isObject(raw) && typeof raw.kind === "string" ? {kind:raw.kind} : {}),
            ...(isObject(raw) && (raw.overflow === true || (Array.isArray(raw.overflow) && raw.overflow.every(id => typeof id === "string"))) ? {overflow:raw.overflow} : {}) });
        }
        if (times.size) accepted.set(key, times);
      }
    }
    if (isObject(state.waiting)) {
      for (const [id, at] of Object.entries(state.waiting)) {
        if (typeof at === "number" && Number.isFinite(at) && at <= now()) waiting.set(id, at);
      }
    }
    if (state.decisions !== undefined) {
      if (!isObject(state.decisions)) throw new Error("invalid claim history");
      for (const [id, value] of Object.entries(state.decisions)) {
        const parts: unknown = JSON.parse(id);
        if (!isObject(value) || typeof value.deviceId !== "string" || typeof value.at !== "number" ||
            !Number.isFinite(value.at) || typeof value.granted !== "boolean" ||
            !Array.isArray(parts) || parts.length !== 3 || parts[0] !== value.deviceId ||
            !parts.every(part => typeof part === "string") || JSON.stringify(parts) !== id) {
          throw new Error("invalid claim decision");
        }
        if (now() - value.at <= REMEMBER_MS) decisions.set(id, { deviceId: value.deviceId, at: value.at, granted: value.granted });
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      pending.clear();
      told.clear();
      accepted.clear();
      waiting.clear();
      decisions.clear();
      saved = "";
      try {
        if (!readHistory) throw error;
        const quarantine = file + ".corrupt-" + randomUUID();
        renameSync(file, quarantine);
        log.warn(`ready alerts: moved damaged history to ${quarantine}. Starting fresh. Some alerts may repeat.`);
      } catch {
        historyAvailable = false;
        log.warn(`ready alerts: unable to read or quarantine ${file}. Check storage and restart.`);
      }
    }
  }

  // After a successful rename the published receipts remain in memory.
  // Never roll them back or grant another claim until the rename is durable.
  let needsSync = false;
  function syncHistory(): void {
    if (options.syncDirectory) options.syncDirectory(options.stateDir);
    else {
      const fd = openSync(options.stateDir,"r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    needsSync = false;
  }
  function available(): boolean {
    if (!historyAvailable) return false;
    if (needsSync) {
      try { syncHistory(); }
      catch { return false; }
    }
    return true;
  }

  function persist(required = false): void {
    if (!available()) {
      if (required) throw new Error("Alert history unavailable");
      return;
    }
    const state: State = {
      pending: Object.fromEntries(pending),
      waiting: Object.fromEntries(waiting),
      decisions: Object.fromEntries(decisions),
      accepted: Object.fromEntries([...accepted].map(([key, entries]) => [key, Object.fromEntries(entries)])),
      told: Object.fromEntries([...told].map(([key, devices]) => [key, Object.fromEntries(devices)])),
    };
    // Disk-only reservations. A restart cannot distinguish a lost APNs
    // reply from an accepted push. Recover these as delivered. While
    // alive, defer claims and clear the reservation on an explicit refusal.
    for (const [delivery,push] of sending) {
      const address = reserved.get(delivery)!;
      const {key,at,recipients,overflow} = push;
      const entries = state.accepted![key] ??= {};
      if (entries[address]) continue;
      const kind = options.devices().find(d=>d.deviceId===recipients[0]?.deviceId)?.deviceKind;
      entries[address] = {at, local:false, dispatching:true, ...(kind ? {kind} : {}),
        ...(overflow.size ? {overflow:overflow.size>64 ? true : [...overflow]} : {})};
      const devices = state.told[key] ??= {};
      for (const {deviceId} of recipients) {
        const prior = devices[deviceId];
        if (typeof prior === "number" || prior?.local) continue;
        const destinations = [...new Set([...(prior?.destinations ?? []),address.slice(64)])];
        devices[deviceId] = {at,destinations:destinations.slice(-MAX_DESTINATIONS)};
      }
    }
    const next = JSON.stringify(state);
    if (next === saved) return;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, next, { mode: 0o600, flag: "wx", flush:true });
      renameSync(temp, file);
      saved = "";
      needsSync = true;
      syncHistory();
      saved = next;
    } catch (error) {
      if (required) throw error;
      log.warn(`ready alerts: couldn't save: ${(error as Error).message}`);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  function addressFor(record: SignInAlertRegistration, userId: string): string {
    return createHash("sha256").update(userId).digest("hex") + destination(record);
  }

  function remember(key: string, address: string, deviceId: string, local = false): void {
    const entries = accepted.get(key) ?? new Map<string, DestinationReceipt>();
    const kind = options.devices().find(d => d.deviceId === deviceId)?.deviceKind;
    if (!entries.get(address)?.local) entries.set(address, { at: now(), local, ...(kind ? {kind} : {}) });
    accepted.set(key, entries);
  }

  function capacity(owners: Map<string, string>) {
    let total = 0;
    const accounts = new Map<string, number>();
    function count(address: string) {
      const account = address.slice(0, 64);
      total++;
      accounts.set(account, (accounts.get(account) ?? 0) + 1);
    }
    const devices = new Map<string,number>();
    const users = new Map<string,number>();
    let receipts = 0;
    function use(device: string, delta: number) {
      const user = owners.get(device);
      if (user) users.set(user, (users.get(user) ?? 0) + delta);
      devices.set(device, (devices.get(device) ?? 0) + delta);
      receipts += delta;
    }
    for (const records of told.values()) for (const id of records.keys()) use(id,1);
    for (const batch of reservedDevices.values()) for (const id of batch) use(id,1);
    for (const entries of accepted.values()) for (const id of entries.keys()) count(id);
    const prefixes = new Map<string,string>();
    for (const devices of told.values()) for (const [device, receipt] of devices) {
      if (typeof receipt !== "number") continue;
      const owner = owners.get(device);
      if (!owner) continue;
      const prefix = prefixes.get(owner) ?? createHash("sha256").update(owner).digest("hex");
      prefixes.set(owner, prefix);
      count(prefix);
    }
    return {
      count,
      use,
      fits(ids: string[], user: string) {
        const limits = options.decisionLimits ?? { device:4096, total:32768 };
        const extras = new Map<string, number>();
        for (const id of ids) extras.set(id,(extras.get(id) ?? 0)+1);
        return receipts + ids.length <= limits.total &&
          (users.get(user) ?? 0) + ids.length <= (limits.account ?? 8192) &&
          [...extras].every(([id,n]) => (devices.get(id) ?? 0) + n <= limits.device);
      },
      hasRoom(address: string, extra: number) {
        const prefix = address.slice(0, 64);
        let inFlight = 0;
        for (const id of reserved.values()) if (id.startsWith(prefix)) inFlight++;
        return total + reserved.size + extra <= (options.decisionLimits?.destinations ?? 65536) &&
          (accounts.get(address.slice(0, 64)) ?? 0) + inFlight + extra <= 16384;
      },
    };
  }

  let room: ReturnType<typeof capacity> | undefined;

  function alreadyTold(key: string, deviceId: string, owner: string): boolean {
    const record = store.get(deviceId);
    return !!told.get(key)?.has(deviceId) || !!(record && accepted.get(key)?.has(addressFor(record, owner)));
  }

  function delivered(key: string, record: SignInAlertRegistration, owner: string): boolean {
    if (accepted.get(key)?.has(addressFor(record, owner))) return true;
    const prior = told.get(key)?.get(record.deviceId);
    return typeof prior === "number" || (!!prior && (prior.local || prior.destinations.length >= MAX_DESTINATIONS || prior.destinations.includes(destination(record))));
  }

  function tell(key: string, deviceId: string, record?: SignInAlertRegistration): void {
    const devices = told.get(key) ?? new Map<string, Delivery>();
    const prior = devices.get(deviceId);
    if (record && (typeof prior === "number" || prior?.local)) return;
    if (record && typeof prior !== "number") {
      if (prior && (prior.destinations.length >= MAX_DESTINATIONS || prior.destinations.includes(destination(record)))) return;
      const destinations = [...(prior?.destinations ?? []), destination(record)];
      devices.set(deviceId, { at: now(), destinations });
    } else devices.set(deviceId, now());
    told.set(key, devices);
  }

  function untell(key: string, deviceId: string): void {
    told.get(key)?.delete(deviceId);
  }

  /** Registered for these, and still signed in as something that may be told. */
  function audience(tracking = false): Array<{ record: SignInAlertRegistration; device: ReadyDevice }> {
    const devices = new Map(options.devices().map((device) => [device.deviceId, device]));
    const records = store.list();
    // Don't send private titles to an address registered by multiple accounts.
    const owners = new Map<string, Set<string>>();
    for (const record of records) {
      const user = devices.get(record.deviceId)?.userId;
      if (!user) continue;
      const address = destination(record);
      const users = owners.get(address) ?? new Set<string>();
      users.add(user);
      owners.set(address, users);
    }
    return records.flatMap((record) => {
      if (!tracking && owners.get(destination(record))?.size !== 1) return [];
      const device = devices.get(record.deviceId);
      return record.ready && device && (device.deviceKind === "phone" || device.deviceKind === "computer")
        ? [{ record:{...record}, device:{...device} }]
        : [];
    });
  }

  function pruneDecisions(at: number): Map<string, string> {
    const owners = options.sessionOwners?.() ?? new Map(options.devices().map(d => [d.deviceId, d.userId]));
    for (const id of waiting.keys()) if (!owners.has(id) || store.get(id)) waiting.delete(id);
    for (const [id, decision] of decisions) {
      if (at - decision.at > REMEMBER_MS || !owners.has(decision.deviceId)) decisions.delete(id);
    }
    for (const [key, entries] of accepted) {
      for (const [address, time] of entries) if (at - time.at > REMEMBER_MS) entries.delete(address);
      if (!entries.size) accepted.delete(key);
    }
    room = undefined;
    for (const [key, devices] of told) {
      const title = pending.get(key);
      if (title && devices.size > 0) title.announced = true;
      for (const [deviceId, time] of devices) if (!owners.has(deviceId) || at - (typeof time === "number" ? time : time.at) > REMEMBER_MS) untell(key, deviceId);
      if (devices.size === 0) told.delete(key);
    }
    const available = capacity(owners);
    let kinds: Map<string,string | undefined> | undefined;
    const peers = new Map<string,string[]>();
    for (const registration of store.list()) {
      const owner = owners.get(registration.deviceId);
      if (!owner) continue;
      const address = addressFor(registration, owner);
      const ids = peers.get(address) ?? [];
      ids.push(registration.deviceId);
      peers.set(address, ids);
    }
    for (const [key, devices] of told) {
      // Numeric receipts predate destination tracking or were issued while
      // the phone had no registration. Preserve the original expiry.
      for (const [deviceId, time] of devices) {
        if (typeof time !== "number") continue;
        const owner = owners.get(deviceId);
        const record = store.get(deviceId);
        if (!owner || !record) continue;
        const address = addressFor(record, owner);
        // Binding replaces the slot already reserved by the numeric receipt.
        devices.set(deviceId, { at: time, destinations: [destination(record)], local: true });
        const entries = accepted.get(key) ?? new Map<string, DestinationReceipt>();
        const previous = entries.get(address);
        kinds ??= new Map(options.devices().map(d => [d.deviceId,d.deviceKind]));
        const kind = kinds.get(deviceId) ?? previous?.kind;
        entries.set(address, { at: Math.max(time, previous?.at ?? time), local: true, ...(kind ? {kind} : {}),
          ...(previous?.overflow ? {overflow:previous.overflow} : {}) });
        accepted.set(key, entries);
      }
    }
    // A session can register after the phone was notified. Remember the
    // association while we still know the address, even if it never claims.
    for (const [key, entries] of accepted) for (const [address, receipt] of entries) {
      const ids = peers.get(address) ?? [];
      const devices = told.get(key) ?? new Map<string, Delivery>();
      if (Array.isArray(receipt.overflow)) {
        receipt.overflow = receipt.overflow.filter(id=>owners.has(id) && !devices.has(id) && !ids.includes(id));
        if (!receipt.overflow.length) delete receipt.overflow;
      }
      if (!ids.length) continue;
      if (receipt.local) for (const id of ids) {
        const prior = devices.get(id);
        if (prior && typeof prior !== "number" && !prior.local) {
          devices.set(id,{...prior,at:Math.max(prior.at,receipt.at),local:true});
        }
      }
      const additional = ids.filter(id => !devices.has(id));
      if (!additional.length) continue;
      const owner = owners.get(additional[0]!)!;
      if (!available.fits(additional, owner)) {
        if (receipt.overflow !== true) {
          const unresolved = [...new Set([...(receipt.overflow ?? []), ...additional])];
          receipt.overflow = unresolved.length > 64 ? true : unresolved;
        }
        continue;
      }
      for (const peer of additional) {
        devices.set(peer, { at: receipt.at, destinations: [address.slice(64)], local: receipt.local });
        available.use(peer, 1);
      }
      told.set(key, devices);
    }
    room = capacity(owners);
    return owners;
  }

  // Never evict an unexpired receipt. Reject the whole batch before telling
  // anyone so a smaller retry can still obtain the original decision.
  function checkCapacity(deviceId: string, keys: string[], ids: string[] | undefined, owners: Map<string, string>, peers: string[]): void {
    const owner = owners.get(deviceId);
    if (!owner) throw new ApiError(403, "session_required", "Sign in to claim alerts.");
    const limits = options.decisionLimits ?? { device: 4096, total: 32768 };
    function check(existing: Iterable<string>, extra: number): void {
      if (!extra) return;
      let used = 0, accountUsed = 0, total = 0;
      for (const id of existing) {
        if (id === deviceId) used++;
        if (owners.get(id) === owner) accountUsed++;
        total++;
      }
      if (used + extra > limits.device || accountUsed + extra > (limits.account ?? 8192) ||
          total + extra > limits.total) {
        throw new ApiError(429, "ready_claim_limit", "Too many pending alert receipts. Try again later.");
      }
    }
    const fresh = ids ? keys.filter((key, i) => !decisions.has(JSON.stringify([deviceId, key, ids[i]]))) : keys;
    if (ids) check(Array.from(decisions.values(), d => d.deviceId), fresh.length);
    const grants = new Set(fresh.filter(key => !alreadyTold(key, deviceId, owner)));
    const prefix = createHash("sha256").update(owner).digest("hex");
    // At saturation we can remember the destination but not every session
    // sharing it. A rotated token cannot disprove an earlier association.
    const registered = store.get(deviceId);
    const kind = registered ? undefined : options.devices().find(d => d.deviceId === deviceId)?.deviceKind;
    for (const key of grants) {
      const entries = accepted.get(key);
      if (!entries) continue;
      const prior = [...entries].filter(([address]) => address.startsWith(prefix));
      if (prior.some(([,r]) => r.overflow === true || r.overflow?.includes(deviceId))) {
        throw new ApiError(429, "ready_claim_limit", "Too many pending alert receipts. Try again later.");
      }
      if (!registered && prior.some(([,r]) => !kind || !r.kind || r.kind === kind)) {
        // Give this session two minutes to register. Local-only devices
        // must eventually be able to announce, even across a restart.
        if (!waiting.has(deviceId)) {
          waiting.set(deviceId, now());
          persist();
        }
        if (now() - waiting.get(deviceId)! < 120_000) {
          throw new ApiError(503, "ready_push_pending", "Alert registration pending. Try again.");
        }
      }
    }
    if (grants.size && !room?.hasRoom(prefix, grants.size)) {
      throw new ApiError(429, "ready_claim_limit", "Too many pending alert receipts. Try again later.");
    }
    const extra: string[] = [];
    for (const key of new Set(fresh)) {
      // pruneDecisions already linked eligible peers or marked
      // overflow. An overflow receipt alone proves a known denial.
      if (registered && accepted.get(key)?.get(addressFor(registered,owner))?.overflow && !grants.has(key)) continue;
      if (!told.get(key)?.has(deviceId)) extra.push(deviceId);
      if (grants.has(key)) for (const peer of peers) {
        if (!told.get(key)?.has(peer)) extra.push(peer);
      }
    }
    if (extra.length && !room?.fits(extra,owner)) {
      throw new ApiError(429, "ready_claim_limit", "Too many pending alert receipts. Try again later.");
    }
  }

  function noteDownloads(activity: ActivityResponse, at: number): Set<string> {
    const downloading = new Set<string>();
    for (const item of activity.items) {
      const key = summaryKey(item);
      // Not matched to a title yet; it will be under its own name soon.
      if (key.startsWith("download:")) continue;
      downloading.add(key);
      const known = pending.get(key);
      // More of a title someone has already heard about is news again.
      const again = known?.leftAt !== undefined && (known.announced || (told.get(key)?.size ?? 0) > 0);
      if (!known || again) {
        pending.set(key, { title: item.title, before: {}, readyAt: {} });
        told.delete(key);
        accepted.delete(key);
      } else {
        delete known.leftAt;
        delete known.lastLook;
        // The rest is still coming, so what arrived waits for it.
        known.readyAt = {};
      }
    }
    for (const [key, title] of pending) {
      if (!downloading.has(key)) title.leftAt ??= at;
      if (title.leftAt !== undefined && at - title.leftAt > GIVE_UP_MS) pending.delete(key);
    }
    pruneDecisions(at);
    return downloading;
  }

  async function send(key: string, title: string, record: SignInAlertRegistration, owner: string): Promise<void> {
    // A concurrent claim must never persist an unconfirmed push as delivered.
    const address = destination(record);
    const delivery = JSON.stringify(["address", address, key]);
    const receipt = addressFor(record, owner);
    if (sending.has(delivery) || delivered(key, record, owner) || !room?.hasRoom(receipt, 1)) return;
    if (!audience().some(r => r.device.userId === owner && r.record.deviceId === record.deviceId &&
        sameRegistration(r.record,record))) return;
    // Only an opted-in session initiates a push, but every session on that
    // phone can claim locally after unregistering.
    const owners = options.sessionOwners?.() ?? new Map(options.devices().map(d => [d.deviceId,d.userId]));
    const recipients = store.list().filter(r => owners.get(r.deviceId) === owner && destination(r) === address);
    if (!recipients.some(r => r.deviceId === record.deviceId && sameRegistration(r,record))) return;
    const extra = recipients.map(r => r.deviceId).filter(id => !told.get(key)?.has(id));
    if (!room.fits(extra,owner)) return;
    for (const id of extra) room.use(id,1);
    reservedDevices.set(delivery,extra);
    reserved.set(delivery, receipt);
    const guarded = new Set(recipients.map(r => JSON.stringify([r.deviceId,key])));
    const overflow = new Set<string>();
    sending.set(delivery,{owner,key,guarded,at:now(),recipients,overflow});
    // Retain new sessions until APNs answers, even if they deregister first.
    function observe(owners: Map<string,string>) {
      for (const peer of store.list()) {
        if (owners.get(peer.deviceId) !== owner || destination(peer) !== address ||
            recipients.some(r => r.deviceId === peer.deviceId)) continue;
        guarded.add(JSON.stringify([peer.deviceId,key]));
        if (!told.get(key)?.has(peer.deviceId)) {
          if (!room?.fits([peer.deviceId],owner)) { overflow.add(peer.deviceId); continue; }
          extra.push(peer.deviceId);
          room.use(peer.deviceId,1);
        }
        recipients.push({...peer});
      }
    }
    observeRegistration.add(observe);
    try {
      persist(true);
      const dispatch = async () => sender.send({
        environment: record.environment,
        token: record.token,
        headers: {
          "apns-push-type": "alert",
          "apns-topic": record.bundleId,
          "apns-priority": "10",
          "apns-expiration": String(Math.floor((now() + EXPIRES_MS) / 1000)),
          // The app's own name for this notice, so neither can pile up on the other.
          "apns-collapse-id": `ready.${key}`,
        },
        payload: {
          aps: { alert: { title, body: "Ready to watch." }, sound: "default", "thread-id": "ready" },
          churnReady: { key },
        },
      });
      const result = await dispatch().catch(error => {
        if (notDispatched(error)) throw error;
        log.warn("ready alerts: no APNs reply, retaining the delivery reservation");
        return undefined;
      });
      if (!result || result.status === 0 || (result.status >= 200 && result.status < 300)) {
        // Retain the accepted destination even during a registration gap.
        // Local delivery is suppressed, but another APNs address is eligible.
        const arrival = pending.get(key);
        if (arrival) arrival.announced = true;
        if (!accepted.get(key)?.has(receipt)) room?.count(receipt);
        remember(key, receipt, record.deviceId);
        if (overflow.size) accepted.get(key)!.get(receipt)!.overflow = overflow.size > 64 ? true : [...overflow];
        for (const recipient of recipients) tell(key, recipient.deviceId, recipient);
        persist();
        return;
      }
      if (result.status === 410 || (result.status === 400 && DEAD_TOKEN_REASONS.has(result.reason ?? ""))) {
        log.info(`ready alerts: token ${tokenTail(record.token)} is gone (${result.reason ?? result.status}); forgetting it`);
        if (sameRegistration(store.get(record.deviceId), record)) store.remove(record.deviceId);
        return;
      }
      if (result.status === 403 && (result.reason === "ExpiredProviderToken" || result.reason === "InvalidProviderToken")) {
        options.onProviderTokenRejected?.();
      }
      log.warn(`ready alerts: APNs refused ${tokenTail(record.token)}: ${result.status} ${result.reason ?? ""}`);
    } catch (error) {
      log.warn(`ready alerts: push to ${tokenTail(record.token)} failed: ${(error as Error).message}`);
    } finally {
      for (const id of extra) if (!told.get(key)?.has(id)) room?.use(id,-1);
      observeRegistration.delete(observe);
      reservedDevices.delete(delivery);
      reserved.delete(delivery);
      sending.delete(delivery);
      persist();
    }
  }

  async function check(): Promise<void> {
    if (!available()) return;
    const people = audience(true);
    if (!people.length && !told.size && !accepted.size && !pending.size &&
        !options.devices().some(d => d.deviceKind === "phone" || d.deviceKind === "computer")) return;
    let activity: ActivityResponse;
    try {
      activity = await options.activity();
    } catch (error) {
      log.warn(`ready alerts: download list unavailable: ${(error as Error).message}`);
      return;
    }
    // Without qBittorrent the list is empty, which would read as "all done".
    if (activity.services.some((service) => service.state !== "ok")) return;
    const at = now();
    const downloading = noteDownloads(activity, at);

    // Each person's library, read at most once a pass and only when needed.
    const libraries = new Map<string, Promise<Map<string, string | null> | undefined>>();
    const libraryOf = (device: ReadyDevice) => {
      const known = libraries.get(device.userId);
      if (known) return known;
      const reading = options.library(device).then(
        (items) => new Map(items.flatMap((item) => {
          const key = libraryKey(item);
          return key === undefined ? [] : [[key, item.addedAt ?? null] as const];
        })),
        (error: unknown) => {
          log.warn(`ready alerts: library unavailable: ${(error as Error).message}`);
          return undefined;
        },
      );
      libraries.set(device.userId, reading);
      return reading;
    };

    for (const [key, title] of pending) {
      if (downloading.has(key)) {
        for (const { device } of people) {
          if (title.before[device.userId] !== undefined) continue;
          const library = await libraryOf(device);
          if (library) title.before[device.userId] = library.has(key) ? library.get(key) ?? "" : null;
        }
        continue;
      }
      const waiting = people.filter(({ record, device }) => !delivered(key, record, device.userId));
      const often = at - (title.leftAt ?? at) < OFTEN_MS;
      if (waiting.length === 0 || (!often && at - (title.lastLook ?? 0) < SELDOM_MS)) continue;
      title.lastLook = at;
      await Promise.all(waiting.map(async ({ record, device }) => {
        const before = title.before[device.userId];
        // Signed in since the download began: no telling what is new to them.
        if (before === undefined) return;
        const library = await libraryOf(device);
        if (!library?.has(key)) return;
        // A cancelled extra episode, or one still being imported.
        if (before !== null && (library.get(key) ?? "") <= before) return;
        const readyAt = title.readyAt[device.userId] ??= at;
        if (at - readyAt < CLAIM_MS || delivered(key, record, device.userId)) return;
        // The library read can outlive the session or the push registration.
        const current = audience().find(entry=>entry.device.deviceId === device.deviceId);
        if (!current || current.device.userId !== device.userId || current.device.deviceKind !== device.deviceKind ||
            current.device.accessToken !== device.accessToken || !sameRegistration(current.record, record)) return;
        await send(key, title.title, record, device.userId);
      }));
    }
  }

  return {
    registered(): void {
      if (!available()) return;
      const owners = pruneDecisions(now());
      for (const observe of observeRegistration) observe(owners);
      persist();
    },
    /** One look now; resolves when every push has been answered. */
    check(): Promise<void> {
      running ??= check().finally(() => {
        running = undefined;
        persist();
      });
      return running;
    },
    /** Which of these arrivals this device should announce itself: those it hasn't been told about. */
    claim(deviceId: string, keys: string[], claimIds?: string[]): string[] {
      if (!available()) throw new ApiError(503, "ready_history_unavailable", "Alert history unavailable.");
      const at = now();
      // A pure retry reads only the requested receipts. A sweep or the next
      // fresh request still reclaims expired decisions and revoked sessions.
      if (claimIds) {
        const replies = keys.map((key, i) => decisions.get(JSON.stringify([deviceId, key, claimIds[i]])));
        if (replies.every(reply => reply && at - reply.at <= REMEMBER_MS)) {
          const active = options.sessionOwners?.().has(deviceId) ?? options.devices().some(d => d.deviceId === deviceId);
          if (active) return keys.filter((_, i) => replies[i]?.granted);
        }
      }
      const owners = pruneDecisions(at);
      const registration = store.get(deviceId);
      if (keys.some((key, i) => ([...sending.values()].some(push =>
          push.guarded.has(JSON.stringify([deviceId,key])) ||
          (!registration && push.owner === owners.get(deviceId) && push.key === key)) ||
          (registration && sending.has(JSON.stringify(["address", destination(registration), key])))) &&
          !(claimIds && decisions.has(JSON.stringify([deviceId, key, claimIds[i]]))))) {
        throw new ApiError(503, "ready_push_pending", "Alert delivery pending. Try again.");
      }
      const mine: string[] = [];
      const added = new Map<string, string>();
      const linked = new Set<string>();
      const peers = registration ? store.list().filter(r => r.deviceId !== deviceId &&
        owners.get(r.deviceId) === owners.get(deviceId) &&
        destination(r) === destination(registration)).map(r => r.deviceId) : [];
      const shared: [string,string,Delivery?][] = [];
      checkCapacity(deviceId, keys, claimIds, owners, peers);
      const owner = owners.get(deviceId)!;
      const address = registration && addressFor(registration, owner);
      for (const [index, key] of keys.entries()) {
        const id = claimIds?.[index];
        const receipt = id && JSON.stringify([deviceId, key, id]);
        // A newer download can reset told. Retrying a lost reply must not
        // consume that arrival, even when the original answer was empty.
        const previous = receipt ? decisions.get(receipt) : undefined;
        if (previous && at - previous.at <= REMEMBER_MS) {
          if (previous.granted) mine.push(key);
          continue;
        }
        const granted = !alreadyTold(key, deviceId, owner);
        if (receipt) {
          decisions.set(receipt, { deviceId, at, granted });
          added.set(receipt, key);
        }
        if (granted) {
          room?.count(address ?? createHash("sha256").update(owner).digest("hex"));
          room?.use(deviceId,1);
          tell(key, deviceId);
          if (address) remember(key, address, deviceId, true);
          mine.push(key);
        }
        if (registration && address && (granted || !told.get(key)?.has(deviceId))) {
          const time = accepted.get(key)?.get(address);
          if (time !== undefined && (granted || !time.overflow)) {
            if (!granted) room?.use(deviceId,1);
            const devices = told.get(key) ?? new Map<string, Delivery>();
            devices.set(deviceId, { ...time, destinations: [destination(registration)] });
            if (granted) for (const peer of peers) {
              const prior = devices.get(peer);
              if (prior !== undefined) {
                if (typeof prior !== "number" && !prior.local) {
                  shared.push([key,peer,prior]);
                  devices.set(peer,{...prior, at, local:true});
                }
                continue;
              }
              devices.set(peer, { ...time, destinations: [destination(registration)] });
              room?.use(peer,1);
              shared.push([key,peer]);
            }
            told.set(key, devices);
            if (!granted) linked.add(key);
          }
        }
      }
      try {
        persist(added.size > 0);
      } catch (error) {
        if (!historyAvailable || needsSync) throw error;
        for (const [key,peer,prior] of shared) {
          if (prior === undefined) untell(key,peer);
          else told.get(key)?.set(peer,prior);
        }
        for (const key of linked) untell(key, deviceId);
        for (const [receipt, key] of added) {
          if (decisions.get(receipt)?.granted) {
            untell(key, deviceId);
            if (address) accepted.get(key)?.delete(address);
          }
          decisions.delete(receipt);
        }
        for (const key of keys) {
          if (told.get(key)?.size === 0) told.delete(key);
          if (accepted.get(key)?.size === 0) accepted.delete(key);
        }
        room = capacity(owners);
        throw error;
      }
      return mine;
    },
  };
}

export type ReadyAlerts = ReturnType<typeof createReadyAlerts>;
