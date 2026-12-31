import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** How long a held download may be idle in every queue listing before its space
 * is returned. One listing never proves that an add was refused or an import
 * failed. The limit also ends holds whose import failed for good or whose result
 * was missed, so a seeding torrent cannot charge its owner forever. Later
 * progress still counts, through the owner tag or the library. */
export const IDLE_RELEASE_MS = 24 * 60 * 60_000;
/** The most idle time one listing can add, so an outage does not count as idle. */
export const IDLE_STEP_MS = 10 * 60_000;
/** Idle time is saved this often, not on every poll. */
const IDLE_SAVE_MS = 60_000;

/** What one complete queue listing says about a held download. A `counted` size is
 * one the same listing already charges to the owner as an active torrent; "idle"
 * means that it is missing or no longer downloading; "unknown" that the listing
 * could not tell: that time does not count, and what came before it does. */
export type HoldSighting = { counted: number } | "waiting" | "idle" | "unknown";

/** The import of a download, as the arr's history will name it. */
export interface ImportEvidence {
  service: "sonarr" | "radarr";
  downloadId: string;
  /** Every movie or episode it should import, from which file, and when that was
   * first asked for. Earlier imports do not count. */
  files: [id: number, source: string, since: string][];
}

/** Reading must not create the file: most installs never hold anything. */
export const hasHolds = (dir: string) => existsSync(path.join(dir, "download-holds.sqlite"));

/** A change between reading queue usage and spending the remaining space
 * invalidates the snapshot. Never wait on network I/O inside a transaction. */
export function downloadHolds(dir: string) {
  // The wait for another process is short because it stops the whole server.
  function transaction<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(dir, { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(path.join(dir, "download-holds.sqlite"));
    try {
      db.exec(`
        PRAGMA busy_timeout=50;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), idle INTEGER NOT NULL DEFAULT 0, checked INTEGER, import TEXT);
        CREATE TABLE IF NOT EXISTS revision(owner TEXT PRIMARY KEY, value INTEGER NOT NULL);
      `);
      const result = fn(db);
      db.exec("COMMIT");
      return result;
    } finally {
      db.close();
    }
  }

  const version = (db: DatabaseSync, owner: string) =>
    Number(db.prepare("SELECT value FROM revision WHERE owner=?").get(owner)?.value ?? 0);
  const changed = (db: DatabaseSync, owner: string) => db.prepare(
    "INSERT INTO revision VALUES(?,1) ON CONFLICT(owner) DO UPDATE SET value=value+1",
  ).run(owner);
  return {
    revision: (owner: string) => transaction(db => version(db, owner)),
    reserve(owner: string, ticket: string | undefined, bytes: number, expected: number, check: () => void) {
      return transaction(db => {
        if (version(db, owner) !== expected) return false;
        check();
        if (ticket !== undefined) {
          db.prepare("INSERT INTO holds(ticket,owner,bytes) VALUES(?,?,?)").run(ticket, owner, bytes);
          changed(db, owner);
        }
        return true;
      });
    },
    drop(owner: string, ticket: string) {
      transaction(db => {
        if (db.prepare("DELETE FROM holds WHERE ticket=? AND owner=?").run(ticket, owner).changes) changed(db, owner);
      });
    },
    /** Remember an import before it is sent. A retry adds to the attempts before
     * it, since each may bring in a part of the download. */
    importing(ticket: string, evidence: ImportEvidence) {
      transaction(db => {
        const saved = db.prepare("SELECT import FROM holds WHERE ticket=?").get(ticket)?.import;
        const prior = saved ? JSON.parse(String(saved)) as ImportEvidence : undefined;
        const files = new Map(evidence.files.map(file => [JSON.stringify(file.slice(0, 2)), file]));
        if (prior?.service === evidence.service && prior.downloadId === evidence.downloadId) {
          for (const file of prior.files) files.set(JSON.stringify(file.slice(0, 2)), file);
        }
        db.prepare("UPDATE holds SET import=? WHERE ticket=?").run(JSON.stringify({ ...evidence, files: [...files.values()] }), ticket);
      });
    },
    /** Every import whose space is still held, read once however many torrents seed. */
    imports: () => transaction(db => db.prepare("SELECT ticket,import FROM holds WHERE import IS NOT NULL").all()
      .map(row => [String(row.ticket), JSON.parse(String(row.import)) as ImportEvidence] as const)),
    /** The library's own size replaces the held space, unless another attempt was
     * remembered since its evidence was read. */
    landed(imports: Iterable<readonly [ticket: string, evidence: ImportEvidence]>) {
      transaction(db => {
        for (const [ticket, evidence] of imports) {
          const owner = db.prepare("DELETE FROM holds WHERE ticket=? AND import=? RETURNING owner")
            .get(ticket, JSON.stringify(evidence))?.owner;
          if (owner !== undefined) changed(db, String(owner));
        }
      });
    },
    /** qBittorrent confirmed that these downloads are gone. */
    release(tickets: Iterable<string>) {
      transaction(db => {
        for (const ticket of tickets) {
          const owner = db.prepare("DELETE FROM holds WHERE ticket=? RETURNING owner").get(ticket)?.owner;
          if (owner !== undefined) changed(db, String(owner));
        }
      });
    },
    /** Records a listing and returns the bytes per owner that it does not count. */
    observe(sighting: (ticket: string, owner: string) => HoldSighting, now = Date.now()): Map<string, number> {
      return transaction(db => {
        const outstanding = new Map<string, number>();
        const remove = db.prepare("DELETE FROM holds WHERE ticket=?");
        const mark = db.prepare("UPDATE holds SET idle=?, checked=? WHERE ticket=?");
        for (const row of db.prepare("SELECT ticket,owner,bytes,idle,checked FROM holds").all()) {
          const owner = String(row.owner);
          const seen = sighting(String(row.ticket), owner);
          if (seen === "idle") {
            const since = row.checked === null ? undefined : now - Number(row.checked);
            const idle = Number(row.idle) + Math.min(Math.max(since ?? 0, 0), IDLE_STEP_MS);
            if (idle >= IDLE_RELEASE_MS) {
              remove.run(row.ticket!);
              changed(db, owner);
              continue;
            }
            if (since === undefined || since < 0 || since >= IDLE_SAVE_MS) mark.run(idle, now, row.ticket!);
          } else if (row.checked !== null || (seen !== "unknown" && row.idle !== 0)) {
            mark.run(seen === "unknown" ? row.idle! : 0, null, row.ticket!);
          }
          if (typeof seen !== "object") {
            outstanding.set(owner, (outstanding.get(owner) ?? 0) + Number(row.bytes));
          } else if (seen.counted !== row.bytes) {
            // The torrent's real size, which still holds once it has finished.
            db.prepare("UPDATE holds SET bytes=? WHERE ticket=?").run(seen.counted, row.ticket!);
            changed(db, owner);
          }
        }
        return outstanding;
      });
    },
  };
}
