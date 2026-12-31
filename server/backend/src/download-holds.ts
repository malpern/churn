import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** How long a held download must stay out of every queue listing before its
 * space is returned. One missing listing never proves that an add was refused.
 * A download that appears later still counts through its owner tag. */
export const ABSENT_RELEASE_MS = 24 * 60 * 60_000;

/** What one complete queue listing says about a held download. */
export type HoldSighting = "accounted" | "present" | "absent";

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
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), absent INTEGER);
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
    reserve(owner: string, ticket: string | undefined, bytes: number, expected: number, check: (held: number) => void) {
      return transaction(db => {
        if (version(db, owner) !== expected) return false;
        const row = db.prepare("SELECT COALESCE(SUM(bytes),0) AS held FROM holds WHERE owner=?").get(owner)!;
        check(Number(row.held));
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
    /** The library now counts this download, whoever owns it. */
    landed(ticket: string) {
      transaction(db => {
        const owner = db.prepare("SELECT owner FROM holds WHERE ticket=?").get(ticket)?.owner;
        if (owner === undefined) return;
        db.prepare("DELETE FROM holds WHERE ticket=?").run(ticket);
        changed(db, String(owner));
      });
    },
    observe(sighting: (ticket: string, owner: string) => HoldSighting, now = Date.now()) {
      transaction(db => {
        const remove = db.prepare("DELETE FROM holds WHERE ticket=?");
        const mark = db.prepare("UPDATE holds SET absent=? WHERE ticket=?");
        for (const row of db.prepare("SELECT ticket,owner,absent FROM holds").all()) {
          const seen = sighting(String(row.ticket), String(row.owner));
          if (seen === "accounted" ||
              (seen === "absent" && row.absent !== null && now - Number(row.absent) >= ABSENT_RELEASE_MS)) {
            remove.run(row.ticket!);
            changed(db, String(row.owner));
          } else if ((seen === "absent") !== (row.absent !== null)) {
            mark.run(seen === "absent" ? now : null, row.ticket!);
          }
        }
      });
    },
  };
}
