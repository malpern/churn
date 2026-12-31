import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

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
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0));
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
          db.prepare("INSERT INTO holds VALUES(?,?,?)").run(ticket, owner, bytes);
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
    observe(accounted: (ticket: string, owner: string) => boolean) {
      transaction(db => {
        const remove = db.prepare("DELETE FROM holds WHERE ticket=?");
        for (const row of db.prepare("SELECT ticket,owner FROM holds").all()) {
          if (accounted(String(row.ticket), String(row.owner))) {
            remove.run(row.ticket!);
            changed(db, String(row.owner));
          }
        }
      });
    },
  };
}
