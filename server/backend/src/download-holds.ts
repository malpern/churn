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

/** What one complete queue listing says about a held download. "counted" means
 * the same listing already charges its size to the owner as an active torrent;
 * "idle" that it is missing or no longer downloading. */
export type HoldSighting = "counted" | "waiting" | "idle";

/** What a sent import should change, kept so a restart can still recognise it. */
export interface ImportEvidence {
  service: "sonarr" | "radarr";
  arrId: number;
  episodeIds: number[];
  /** Library file per movie or episode before the import; null when it had none. */
  before: [id: number, fileId: number | null][];
}

/** Reading must not create the file: most installs never hold anything. */
export const hasHolds = (dir: string) => existsSync(path.join(dir, "download-holds.sqlite"));

/** A change between reading queue usage and spending the remaining space
 * invalidates the snapshot. Never wait on network I/O inside a transaction. */
export function downloadHolds(dir: string) {
  function transaction<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(dir, { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(path.join(dir, "download-holds.sqlite"));
    try {
      db.exec(`
        PRAGMA busy_timeout=500;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), idle INTEGER, import TEXT);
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
    /** Remember what an import is about to change. */
    importing(ticket: string, evidence: ImportEvidence) {
      transaction(db => {
        db.prepare("UPDATE holds SET import=? WHERE ticket=?").run(JSON.stringify(evidence), ticket);
      });
    },
    /** Every import whose space is still held, read once however many torrents seed. */
    imports: () => transaction(db => db.prepare("SELECT ticket,import FROM holds WHERE import IS NOT NULL").all()
      .map(row => [String(row.ticket), JSON.parse(String(row.import)) as ImportEvidence] as const)),
    /** The library's own size replaces the held space. */
    landed(tickets: Iterable<string>) {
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
        const mark = db.prepare("UPDATE holds SET idle=? WHERE ticket=?");
        for (const row of db.prepare("SELECT ticket,owner,bytes,idle FROM holds").all()) {
          const owner = String(row.owner);
          const seen = sighting(String(row.ticket), owner);
          if (seen === "idle" && row.idle !== null && now - Number(row.idle) >= IDLE_RELEASE_MS) {
            remove.run(row.ticket!);
            changed(db, owner);
            continue;
          }
          if ((seen === "idle") !== (row.idle !== null)) mark.run(seen === "idle" ? now : null, row.ticket!);
          if (seen !== "counted") outstanding.set(owner, (outstanding.get(owner) ?? 0) + Number(row.bytes));
        }
        return outstanding;
      });
    },
  };
}
