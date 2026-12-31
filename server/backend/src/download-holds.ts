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

/** What one complete queue listing says about a held download. "counted" means the
 * same listing already charges it to the owner as an active torrent; "idle" that
 * it is missing or no longer downloading; "unknown" that the listing could not
 * tell: that time does not count, and what came before it does. */
export type HoldState = "counted" | "waiting" | "idle" | "unknown";
/** With the torrent's real size, once that is known, and the older hold that
 * already stands for the same torrent, if there is one. */
export interface HoldSighting { state: HoldState; size?: number; same?: string }

/** The import of a download, as the arr's history will name it. */
export interface ImportEvidence {
  service: "sonarr" | "radarr";
  downloadId: string;
  /** Every movie or episode it should import, from which file, when that was first
   * asked for (earlier imports do not count), and the size of the file. */
  files: [id: number, source: string, since: string, size?: number][];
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
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), landed INTEGER NOT NULL DEFAULT 0, idle INTEGER NOT NULL DEFAULT 0, checked INTEGER, asked INTEGER, import TEXT);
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
    /** Changes whenever anyone's held space does. */
    generation: () => transaction(db => Number(db.prepare("SELECT total(value) AS sum FROM revision").get()!.sum)),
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
          for (const [id, source, since, size] of prior.files) {
            const key = JSON.stringify([id, source]);
            files.set(key, [id, source, since, files.get(key)?.[3] ?? size]);
          }
        }
        db.prepare("UPDATE holds SET import=? WHERE ticket=?").run(JSON.stringify({ ...evidence, files: [...files.values()] }), ticket);
      });
    },
    /** Every import whose space is still held, read once however many torrents seed. */
    imports: () => transaction(db => db.prepare("SELECT ticket,import,owner FROM holds WHERE import IS NOT NULL").all()
      .map(row => [String(row.ticket), JSON.parse(String(row.import)) as ImportEvidence, String(row.owner)] as const)),
    /** The library's own size replaces the held space, of the whole download or of
     * the `bytes` that landed so far. Does nothing when another attempt was
     * remembered since the evidence was read, or a later reading saw more land. */
    landed(imports: Iterable<readonly [ticket: string, evidence: ImportEvidence, bytes?: number]>) {
      transaction(db => {
        for (const [ticket, evidence, bytes] of imports) {
          const seen = JSON.stringify(evidence);
          const owner = (bytes === undefined
            ? db.prepare("DELETE FROM holds WHERE ticket=? AND import=? RETURNING owner").get(ticket, seen)
            : db.prepare("UPDATE holds SET landed=? WHERE ticket=? AND import=? AND landed<? RETURNING owner").get(bytes, ticket, seen, bytes))?.owner;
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
    /** Records a listing and returns the bytes per owner that it does not count.
     * `asked` is when the listing was requested: one that was overtaken by a later
     * one changes nothing that the later one found. */
    observe(sighting: (ticket: string, owner: string) => HoldSighting | HoldState, now = Date.now(), asked = now): Map<string, number> {
      return transaction(db => {
        const outstanding = new Map<string, number>();
        const remove = db.prepare("DELETE FROM holds WHERE ticket=?");
        const order = db.prepare("UPDATE holds SET asked=? WHERE ticket=?");
        const mark = db.prepare("UPDATE holds SET idle=?, checked=? WHERE ticket=?");
        const rows = db.prepare("SELECT ticket,owner,bytes,landed,idle,checked,asked,import FROM holds ORDER BY rowid").all();
        const look = (row: (typeof rows)[number]): HoldSighting => {
          const sighted = sighting(String(row.ticket), String(row.owner));
          return typeof sighted === "string" ? { state: sighted } : sighted;
        };
        const overtaken = (row: (typeof rows)[number]) => row.asked !== null && asked < Number(row.asked) && now >= Number(row.asked);
        const holds = new Map(rows.map(row => [String(row.ticket), { row, ...look(row) }]));
        for (const [ticket, { row, same }] of holds) {
          const older = same === undefined ? undefined : holds.get(same)?.row;
          if (!older || overtaken(row) || overtaken(older)) continue;
          // One torrent needs one hold: the older one, as fresh as the newer.
          older.idle = Math.min(Number(older.idle), Number(row.idle));
          older.import ??= row.import!;
          db.prepare("UPDATE holds SET idle=?, import=? WHERE ticket=?").run(older.idle, older.import, same!);
          remove.run(ticket);
          changed(db, String(row.owner));
          holds.delete(ticket);
        }
        for (const { row, state: seen, size } of holds.values()) {
          const owner = String(row.owner);
          // What the listing counts for an active torrent can be less than is known.
          const charge = (bytes: number) => {
            const left = bytes - (seen === "counted" ? size ?? bytes : Number(row.landed));
            if (left > 0) outstanding.set(owner, (outstanding.get(owner) ?? 0) + left);
          };
          if (overtaken(row)) {
            charge(Number(row.bytes));
            continue;
          }
          if (row.asked !== asked) order.run(asked, row.ticket!);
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
          if (size !== undefined && size !== row.bytes) {
            // It still holds once the torrent has finished.
            db.prepare("UPDATE holds SET bytes=? WHERE ticket=?").run(size, row.ticket!);
            changed(db, owner);
          }
          charge(size ?? Number(row.bytes));
        }
        return outstanding;
      });
    },
  };
}
