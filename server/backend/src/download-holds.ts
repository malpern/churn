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
/** With the torrent's real size, once that is known, and an older hold for the
 * same torrent, if there is one. The two are charged once. `sent` says whether
 * the import of this torrent was sent already. */
export interface HoldSighting { state: HoldState; size?: number; same?: string; torrent?: string; sent?: boolean }

/** The import of a download, as the arr's history will name it. */
export interface ImportEvidence {
  service: "sonarr" | "radarr";
  downloadId: string;
  /** Every movie or episode it should import, from which file, when that was first
   * asked for (earlier imports do not count), the size of the file, and whether
   * the history has shown it: a later answer may leave it out. */
  files: [id: number, source: string, since: string, size?: number, landed?: boolean][];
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
        CREATE TABLE IF NOT EXISTS landed(id INTEGER PRIMARY KEY, torrent TEXT NOT NULL UNIQUE);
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
  const total = (db: DatabaseSync) => Number(db.prepare("SELECT total(value) AS sum FROM revision").get()!.sum);
  return {
    revision: (owner: string) => transaction(db => version(db, owner)),
    /** Changes whenever anyone's held space does. */
    generation: () => transaction(total),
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
          for (const [id, source, since, size, landed] of prior.files) {
            const key = JSON.stringify([id, source]);
            files.set(key, [id, source, since, files.get(key)?.[3] ?? size, landed]);
          }
        }
        db.prepare("UPDATE holds SET import=? WHERE ticket=?").run(JSON.stringify({ ...evidence, files: [...files.values()] }), ticket);
      });
    },
    /** Every import whose space is still held, read once however many torrents seed. */
    imports: () => transaction(db => db.prepare("SELECT ticket,import,owner FROM holds WHERE import IS NOT NULL").all()
      .map(row => [String(row.ticket), JSON.parse(String(row.import)) as ImportEvidence, String(row.owner)] as const)),
    /** The library's own size replaces the held space, of the whole download or of
     * the `bytes` that landed so far, `now` known. Does nothing when another
     * attempt was remembered since the evidence was read.
     * Returns the owners with another attempt. */
    landed(imports: Iterable<readonly [ticket: string, evidence: ImportEvidence, bytes?: number, now?: ImportEvidence]>): string[] {
      return transaction(db => {
        const retried: string[] = [];
        for (const [ticket, evidence, bytes, now] of imports) {
          const seen = JSON.stringify(evidence);
          const owner = (bytes === undefined
            ? db.prepare("DELETE FROM holds WHERE ticket=? AND import=? RETURNING owner").get(ticket, seen)
            : db.prepare("UPDATE holds SET landed=max(landed,?1), import=?2 WHERE ticket=?3 AND import=?4 AND (landed<?1 OR import<>?2) RETURNING owner")
              .get(bytes, JSON.stringify(now ?? evidence), ticket, seen))?.owner;
          if (owner !== undefined) {
            changed(db, String(owner));
            if (bytes === undefined) db.prepare("INSERT OR REPLACE INTO landed(torrent) VALUES(?)").run(evidence.downloadId);
          } else {
            const other = db.prepare("SELECT owner FROM holds WHERE ticket=? AND import<>?").get(ticket, seen);
            if (other) retried.push(String(other.owner));
          }
        }
        // Only a request made around the time of the import needs this.
        db.exec("DELETE FROM landed WHERE id <= (SELECT max(id) FROM landed) - 1000");
        return retried;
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
     * one changes nothing that the later one found. Two requested in the same
     * millisecond have no order, so the larger size stands. `check` gets the
     * generation first, and throws to leave everything as it is. */
    observe(sighting: (ticket: string, owner: string) => HoldSighting | HoldState, now = Date.now(), asked = now, check?: (generation: number) => void): Map<string, number> {
      return transaction(db => {
        check?.(total(db));
        const remove = db.prepare("DELETE FROM holds WHERE ticket=?");
        const order = db.prepare("UPDATE holds SET asked=? WHERE ticket=?");
        const landed = db.prepare("SELECT 1 FROM landed WHERE torrent=?");
        const forget = db.prepare("DELETE FROM landed WHERE torrent=?");
        const join = db.prepare("UPDATE holds SET import=?, landed=? WHERE ticket=?");
        const mark = db.prepare("UPDATE holds SET idle=?, checked=? WHERE ticket=?");
        const rows = db.prepare("SELECT ticket,owner,bytes,landed,idle,checked,asked,import FROM holds ORDER BY rowid").all();
        const look = (row: (typeof rows)[number]): HoldSighting => {
          const sighted = sighting(String(row.ticket), String(row.owner));
          return typeof sighted === "string" ? { state: sighted } : sighted;
        };
        const charges = new Map<string, { owner: string; left: number }>();
        const seenRows = new Map(rows.map(row => [String(row.ticket), { row, sight: look(row) }]));
        for (const { row, sight } of seenRows.values()) {
          const first = sight.same === undefined ? undefined : seenRows.get(sight.same)?.row;
          if (!first) continue;
          // Requests that share a torrent share its import, whichever began it.
          const both = [first.import ?? row.import!, Math.max(Number(first.landed), Number(row.landed))] as const;
          for (const one of [first, row]) {
            if (one.import === both[0] && Number(one.landed) === both[1]) continue;
            [one.import, one.landed] = both;
            join.run(...both, one.ticket!);
          }
        }
        for (const { row, sight } of seenRows.values()) {
          const { state: seen, size, same, torrent: hash, sent } = sight;
          const owner = String(row.owner);
          // What the listing counts for an active torrent can be less than is known.
          const charge = (bytes: number) => {
            const left = bytes - (seen === "counted" ? size ?? bytes : Number(row.landed));
            const torrent = same ?? String(row.ticket);
            if (left > (charges.get(torrent)?.left ?? 0)) charges.set(torrent, { owner, left });
          };
          const last = row.asked === null ? -Infinity : Number(row.asked);
          if (now >= last && (asked < last || (asked === last && size !== undefined && size < Number(row.bytes)))) {
            charge(Number(row.bytes));
            continue;
          }
          if (hash !== undefined && !sent) {
            // Added again since: this one still has its import ahead.
            forget.run(hash);
          } else if (hash !== undefined && row.import === null && landed.get(hash)) {
            // It joined a torrent that the library has already.
            remove.run(row.ticket!);
            changed(db, owner);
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
        const outstanding = new Map<string, number>();
        for (const { owner, left } of charges.values()) outstanding.set(owner, (outstanding.get(owner) ?? 0) + left);
        return outstanding;
      });
    },
  };
}
