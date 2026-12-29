import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ApnsSender } from "./apns.js";
import { ApiError } from "./errors.js";
import { tokenTail } from "./live-activity-push.js";
import { summaryKey } from "./live-activity-summary.js";
import type { SignInAlertRegistration, SignInAlertStore } from "./sign-in-alerts.js";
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

interface Pending {
  title: string;
  /** When it left the downloads, Unix ms; unset while downloading. */
  leftAt?: number;
  lastLook?: number;
  /** What each person's library had when the download began: when the title was last added to, or null. */
  before: Record<string, string | null>;
  /** When each person's library first had it, Unix ms. */
  readyAt: Record<string, number>;
}

interface State {
  pending: Record<string, Pending>;
  /** Title key, then device id: when that device was told, Unix ms. */
  told: Record<string, Record<string, number>>;
  decisions?: Record<string,number>;
}

export interface ReadyDevice {
  deviceId: string;
  deviceKind?: string;
  userId: string;
  accessToken: string;
}

export interface ReadyAlertsOptions {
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
  // A positive timestamp is a grant, a negative one is a refusal. These
  // outlive the current download so replay cannot claim a later arrival.
  const decisions = new Map<string,number>();
  const trim = () => {
    const cutoff=now()-REMEMBER_MS;
    for (const [key, devices] of told) {
      for (const [deviceId, time] of devices) if (time < cutoff) untell(key,deviceId);
      if (!devices.size) told.delete(key);
    }

    for (const [key,time] of decisions) if (Math.abs(time)<cutoff) decisions.delete(key);

  };
  const sending = new Set<string>();
  const told = new Map<string, Map<string, number>>();
  let saved = "";
  let running: Promise<void> | undefined;

  try {
    saved = readFileSync(file, "utf8");
    const state: unknown = JSON.parse(saved);
    if (!isObject(state) || !isObject(state.pending) || !isObject(state.told)) throw new Error("not a record");
    for (const [key, value] of Object.entries(state.pending)) {
      if (isObject(value) && typeof value.title === "string" && isObject(value.before) && isObject(value.readyAt)) {
        pending.set(key, value as unknown as Pending);
      }
    }
    if (isObject(state.decisions)) {
      for (const [key,time] of Object.entries(state.decisions)) if (typeof time==="number") decisions.set(key,time);
      trim();
    }
    for (const [key, value] of Object.entries(state.told)) {
      if (isObject(value)) {
        told.set(key, new Map(Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === "number")));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn(`ready alerts: ignoring unreadable ${file}: ${(error as Error).message}`);
    }
  }

  function persist(required=false): void {
    trim();
    const state: State = {
      pending: Object.fromEntries(pending),
      decisions:Object.fromEntries(decisions),
      told: Object.fromEntries([...told].map(([key, devices]) => [key, Object.fromEntries(devices)])),
    };
    const next = JSON.stringify(state);
    if (next === saved) return;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, next, { mode: 0o600, flag: "wx", flush:true });
      renameSync(temp, file);
      saved = next;
    } catch (error) {
      if (required) throw new ApiError(503,"claim_unavailable","Could not save the alert. Please retry.");
      log.warn(`ready alerts: couldn't save: ${(error as Error).message}`);
    } finally {
      try { rmSync(temp, { force: true }); } catch { log.warn("ready alerts: temporary file cleanup failed"); }
    }
  }

  function tell(key: string, deviceId: string): void {
    const devices = told.get(key) ?? new Map<string, number>();
    devices.set(deviceId, now());
    told.set(key, devices);
  }

  function untell(key: string, deviceId: string): void {
    told.get(key)?.delete(deviceId);
  }

  /** Registered for these, and still signed in as something that may be told. */
  function audience(): Array<{ record: SignInAlertRegistration; device: ReadyDevice }> {
    const devices = new Map(options.devices().map((device) => [device.deviceId, device]));
    return store.list().flatMap((record) => {
      const device = devices.get(record.deviceId);
      return record.ready && device && (device.deviceKind === "phone" || device.deviceKind === "computer")
        ? [{ record:{...record}, device:{...device} }]
        : [];
    });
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
      const again = known?.leftAt !== undefined && (told.get(key)?.size ?? 0) > 0;
      if (!known || again) {
        pending.set(key, { title: item.title, before: {}, readyAt: {} });
        told.delete(key);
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
    return downloading;
  }

  async function send(key: string, title: string, record: SignInAlertRegistration): Promise<void> {
    // Before the push, so an app claiming it meanwhile stays quiet.
    const reservation = JSON.stringify([record.deviceId,key]);
    sending.add(reservation);
    try {
      const result = await sender.send({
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
      if (result.status >= 200 && result.status < 300) return tell(key,record.deviceId);
      if (result.status === 410 || (result.status === 400 && DEAD_TOKEN_REASONS.has(result.reason ?? ""))) {
        log.info(`ready alerts: token ${tokenTail(record.token)} is gone (${result.reason ?? result.status}); forgetting it`);
        if (store.get(record.deviceId)?.token === record.token) store.remove(record.deviceId);
        return;
      }
      if (result.status === 403 && (result.reason === "ExpiredProviderToken" || result.reason === "InvalidProviderToken")) {
        options.onProviderTokenRejected?.();
      }
      log.warn(`ready alerts: APNs refused ${tokenTail(record.token)}: ${result.status} ${result.reason ?? ""}`);
    } catch (error) {
      log.warn(`ready alerts: push to ${tokenTail(record.token)} failed: ${(error as Error).message}`);
    } finally { sending.delete(reservation); }
  }

  async function check(): Promise<void> {
    const people = audience();
    if (people.length === 0) return;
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
    trim();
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
      const waiting = people.filter(({ record }) => !told.get(key)?.has(record.deviceId));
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
        if (at - readyAt < CLAIM_MS || told.get(key)?.has(record.deviceId)) return;
        // The library read can outlive the session or the push registration.
        const current = audience().find(entry=>entry.device.deviceId === device.deviceId);
        if (!current || current.device.userId !== device.userId || current.device.deviceKind !== device.deviceKind ||
            current.device.accessToken !== device.accessToken || current.record.token !== record.token ||
            current.record.environment !== record.environment || current.record.bundleId !== record.bundleId ||
            current.record.registeredAt !== record.registeredAt) return;
        await send(key, title.title, record);
      }));
    }
  }

  return {
    /** One look now; resolves when every push has been answered. */
    check(): Promise<void> {
      running ??= check().finally(() => {
        running = undefined;
        persist();
      });
      return running;
    },
    /** Which of these arrivals this device should announce itself: those it hasn't been told about. */
    claim(deviceId: string, keys: string[], claimIds?:string[]): string[] {
      trim();
      const at = Math.max(1,now());
      const pending = new Map<string,number>();
      const mine = new Set<string>();
      const newTitles = new Set<string>();
      const prefix = "["+JSON.stringify(deviceId)+",";
      const used = [...decisions.keys()].filter(key=>key.startsWith(prefix)).length;
      for (const [index,key] of keys.entries()) {
        const id=claimIds?.[index]?.toLowerCase();
        const token=JSON.stringify([deviceId,key,id]);
        const prior=id ? decisions.get(token) : undefined;
        if (prior !== undefined) {
          if (prior>0) mine.add(key);
          continue;
        }
        if (sending.has(JSON.stringify([deviceId,key]))) throw new ApiError(503,"claim_pending","Push in progress. Please retry.");
        const grant=!told.get(key)?.has(deviceId);
        if (grant) newTitles.add(key);
        if (id) pending.set(token,grant ? at : -at);
      }
      const retained = [...told.values()].filter(devices=>devices.has(deviceId)).length;
      if ((pending.size && used+pending.size>10000) || (newTitles.size && retained+newTitles.size>10000)) throw new ApiError(429,"too_many_claims","Too many new alerts for this device.");
      const added = new Set<string>();
      for (const [index,key] of keys.entries()) {
        const id=claimIds?.[index]?.toLowerCase();
        if (id && !pending.has(JSON.stringify([deviceId,key,id]))) continue;
        if (!told.get(key)?.has(deviceId)) {
          tell(key,deviceId);
          added.add(key);
          mine.add(key);
        }
      }
      for (const [key,time] of pending) decisions.set(key,time);
      try { persist(true); }
      catch(error) {
        for (const key of pending.keys()) decisions.delete(key);
        for (const key of added) {
          untell(key,deviceId);
          if (!told.get(key)?.size) told.delete(key);
        }
        throw error;
      }
      return [...mine];
    },
  };
}

export type ReadyAlerts = ReturnType<typeof createReadyAlerts>;
