import type { BlockedDownloadEvent, ReleaseRepickEvent } from "./schemas/activity.js";

export type { BlockedDownloadEvent, ReleaseRepickEvent };

export interface ReleaseEventStore {
  record(event: Omit<ReleaseRepickEvent, "id" | "at">): ReleaseRepickEvent;
  /** Newest first, capped at `limit`. */
  list(limit?: number): ReleaseRepickEvent[];
  recordBlocked(
    event: Omit<BlockedDownloadEvent, "id" | "at"> & { ownerTag?: string },
  ): BlockedDownloadEvent;
  /**
   * The last day's, newest first, capped at `limit`; only events for `ownerTag`
   * when given, and with `unowned` those nobody is known to have asked for.
   */
  listBlocked(limit?: number, ownerTag?: string, unowned?: boolean): BlockedDownloadEvent[];
}

type StoredBlockedEvent = BlockedDownloadEvent & { ownerTag?: string };

function publicBlockedEvent(event: StoredBlockedEvent): BlockedDownloadEvent {
  return { id: event.id, at: event.at, name: event.name, executable: event.executable };
}

const BLOCKED_NOTICE_MS = 24 * 60 * 60 * 1000;

/**
 * Small in-memory rings of recent re-picks and blocked downloads. They let the
 * dashboard explain why a download changed releases or was cancelled.
 */
export function createReleaseEventStore(maxEntries = 20, now = Date.now): ReleaseEventStore {
  const events: ReleaseRepickEvent[] = [];
  const blockedEvents: StoredBlockedEvent[] = [];
  let nextId = 1;

  return {
    record(event) {
      const entry: ReleaseRepickEvent = {
        ...event,
        id: nextId++,
        at: new Date().toISOString(),
      };
      events.unshift(entry);
      if (events.length > maxEntries) {
        events.length = maxEntries;
      }
      return entry;
    },
    list(limit = maxEntries) {
      return events.slice(0, limit);
    },
    recordBlocked(event) {
      const entry: StoredBlockedEvent = {
        ...event,
        id: nextId++,
        at: new Date(now()).toISOString(),
      };
      blockedEvents.unshift(entry);
      if (blockedEvents.length > maxEntries) {
        blockedEvents.length = maxEntries;
      }
      return publicBlockedEvent(entry);
    },
    listBlocked(limit = maxEntries, ownerTag, unowned = false) {
      return blockedEvents
        .filter((event) => now() - Date.parse(event.at) < BLOCKED_NOTICE_MS)
        .filter((event) => ownerTag === undefined || event.ownerTag === ownerTag || (unowned && !event.ownerTag))
        .slice(0, limit)
        .map(publicBlockedEvent);
    },
  };
}
