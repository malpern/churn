import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { ApnsEnvironment, ApnsResult, ApnsSender } from "./apns.js";
import {
  arrivedSummary,
  buildLiveActivitySummary,
  contentState,
  isCloseSummary,
  type LiveActivitySummary,
} from "./live-activity-summary.js";
import type { ActivityResponse } from "./types.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Undefined when no APNs key is set up. */
    liveActivityPusher: LiveActivityPusher | undefined;
  }
}

/**
 * Live Activity pushes: a paired iPhone hands Churn the push token of its
 * "On its way" Live Activity, and Churn keeps that activity current from its
 * own download list while the phone is asleep, then ends it once everything
 * has arrived.
 */

export interface LiveActivityRegistration {
  /** The signed-in device's id (its session's Jellyfin device id). */
  deviceId: string;
  /** The activity's push token, lowercase hex. */
  token: string;
  environment: ApnsEnvironment;
  bundleId: string;
  registeredAt: number;
  /** What this activity was last sent; times are Unix ms. */
  lastSent?: LiveActivitySummary;
  /** The activity was ended; nothing more is sent until a new token arrives. */
  ended?: boolean;
}

const STORE_FILE = "live-activity.json";

function isRegistration(value: unknown): value is LiveActivityRegistration {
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

/** One registration per device, persisted 0600 in the state directory. */
export function createLiveActivityStore(options: { stateDir: string; onWarning?: (message: string) => void }) {
  const file = path.join(options.stateDir, STORE_FILE);
  let records = new Map<string, LiveActivityRegistration>();
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(saved)) throw new Error("not a list");
    records = new Map(saved.filter(isRegistration).map((record) => [record.deviceId, record]));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      options.onWarning?.(`live activity: ignoring unreadable ${file}: ${(error as Error).message}`);
    }
  }

  function persist(): void {
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify([...records.values()]), { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  return {
    get: (deviceId: string) => records.get(deviceId),
    list: () => [...records.values()],
    size: () => records.size,
    /** Adds or replaces the device's registration. */
    put(record: LiveActivityRegistration): void {
      records.set(record.deviceId, record);
      persist();
    },
    remove(deviceId: string): boolean {
      if (!records.delete(deviceId)) return false;
      persist();
      return true;
    },
  };
}

export type LiveActivityStore = ReturnType<typeof createLiveActivityStore>;

export const PUSH_INTERVAL_MS = 30_000;
const STALE_AFTER_MS = 30 * 60 * 1000;
const DISMISS_AFTER_MS = 60 * 60 * 1000;
/** Reasons APNs gives for a token that will never work again. */
const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "ExpiredToken", "Unregistered"]);
/** Reasons that mean the provider token (JWT) should be signed afresh. */
const BAD_PROVIDER_TOKEN_REASONS = new Set(["ExpiredProviderToken", "InvalidProviderToken"]);

export interface LiveActivityPusherOptions {
  store: LiveActivityStore;
  /** Churn's download list. */
  activity: () => Promise<ActivityResponse>;
  sender: ApnsSender;
  now?: () => number;
  intervalMs?: number;
  /** Timers, injectable so tests drive the loop themselves. */
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Whether a device is still signed in; registrations of revoked devices are dropped. */
  isDeviceActive?: (deviceId: string) => boolean;
  /** Called when APNs rejects the provider token, so it is signed again. */
  onProviderTokenRejected?: () => void;
  log?: { info: (message: string) => void; warn: (message: string) => void };
}

/** The last 6 hex characters: enough to tell tokens apart in a log, useless to anyone else. */
export function tokenTail(token: string): string {
  return `…${token.slice(-6)}`;
}

export function createLiveActivityPusher(options: LiveActivityPusherOptions) {
  const { store, sender } = options;
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? PUSH_INTERVAL_MS;
  const setTimer =
    options.setTimer ??
    ((callback: () => void, ms: number) => {
      const handle = setTimeout(callback, ms);
      handle.unref();
      return handle;
    });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  const log = options.log ?? { info: () => {}, warn: () => {} };
  let timer: unknown;
  let running: Promise<void> | undefined;
  let stopped = false;

  /** Pushes only while something is registered and still live. */
  function hasWork(): boolean {
    return store.list().some((record) => !record.ended);
  }

  function schedule(): void {
    if (stopped || timer !== undefined || !hasWork()) return;
    timer = setTimer(() => {
      timer = undefined;
      void tick().finally(schedule);
    }, intervalMs);
  }

  async function send(
    record: LiveActivityRegistration,
    event: "update" | "end",
    summary: LiveActivitySummary,
    nowMs: number,
  ): Promise<boolean> {
    const nowSeconds = Math.floor(nowMs / 1000);
    const aps: Record<string, unknown> = {
      timestamp: nowSeconds,
      event,
      "content-state": contentState(summary),
    };
    if (event === "update") {
      const lead = summary.items[0]?.finishes ?? nowMs;
      aps["stale-date"] = Math.floor((Math.max(lead, nowMs) + STALE_AFTER_MS) / 1000);
    } else {
      aps["dismissal-date"] = Math.floor((nowMs + DISMISS_AFTER_MS) / 1000);
    }
    let result: ApnsResult;
    try {
      result = await sender.send({
        environment: record.environment,
        token: record.token,
        headers: {
          "apns-push-type": "liveactivity",
          "apns-topic": `${record.bundleId}.push-type.liveactivity`,
          "apns-priority": event === "end" ? "10" : "5",
        },
        payload: { aps },
      });
    } catch (error) {
      log.warn(`live activity: push to ${tokenTail(record.token)} failed: ${(error as Error).message}`);
      return false;
    }
    if (result.status >= 200 && result.status < 300) return true;
    if (result.status === 410 || (result.status === 400 && DEAD_TOKEN_REASONS.has(result.reason ?? ""))) {
      log.info(
        `live activity: APNs says token ${tokenTail(record.token)} is gone (${result.status} ${result.reason ?? ""}); forgetting it`,
      );
      if (store.get(record.deviceId)?.token === record.token) store.remove(record.deviceId);
      return false;
    }
    if (result.status === 403 && BAD_PROVIDER_TOKEN_REASONS.has(result.reason ?? "")) {
      options.onProviderTokenRejected?.();
    }
    log.warn(
      `live activity: push to ${tokenTail(record.token)} failed: ${result.status} ${result.reason ?? "(no reason)"}`,
    );
    return false;
  }

  /** Builds the summary once and brings every registered activity up to date. */
  async function runTick(): Promise<void> {
    if (options.isDeviceActive) {
      for (const record of store.list()) {
        if (!options.isDeviceActive(record.deviceId)) {
          log.info(`live activity: device signed out; forgetting ${tokenTail(record.token)}`);
          store.remove(record.deviceId);
        }
      }
    }
    if (!hasWork()) return;
    let activity: ActivityResponse;
    try {
      activity = await options.activity();
    } catch (error) {
      log.warn(`live activity: download list unavailable: ${(error as Error).message}`);
      return;
    }
    // Without qBittorrent the list is empty, which would read as "all done".
    if (activity.services.some((service) => service.state !== "ok")) return;
    const nowMs = now();
    const summary = buildLiveActivitySummary(activity.items, nowMs);

    for (const record of store.list()) {
      if (record.ended) continue;
      const sent = record.lastSent;
      if (summary.items.length === 0) {
        if (!sent || sent.items.length === 0) continue;
        if (await send(record, "end", arrivedSummary(sent), nowMs)) {
          replace(record, { ...record, lastSent: arrivedSummary(sent), ended: true });
        }
        continue;
      }
      if (sent && isCloseSummary(sent, summary)) continue;
      if (await send(record, "update", summary, nowMs)) {
        replace(record, { ...record, lastSent: summary });
      }
    }
  }

  /** Saves what was sent, unless the phone registered a new token meanwhile. */
  function replace(previous: LiveActivityRegistration, next: LiveActivityRegistration): void {
    const current = store.get(previous.deviceId);
    if (current?.token === previous.token) store.put({ ...current, ...next });
  }

  function tick(): Promise<void> {
    if (!running) {
      running = runTick().finally(() => {
        running = undefined;
      });
    }
    return running;
  }

  return {
    /** One pass now; resolves when every push has been answered. */
    tick,
    /** Starts the 30-second loop if anything is registered; a no-op otherwise. */
    wake: schedule,
    /** Whether the loop is waiting for its next pass. */
    get scheduled(): boolean {
      return timer !== undefined;
    },
    stop(): void {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };
}

export type LiveActivityPusher = ReturnType<typeof createLiveActivityPusher>;
