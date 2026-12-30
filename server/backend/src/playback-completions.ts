import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ApiError, UpstreamError } from "./errors.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function syncDirectory(dir: string) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

interface Retention {
  limit: number;
  perSession?: number;
  account?: string;
  perAccount?: number;
  opened?: (db: DatabaseSync) => void;
  expired: (sessionHash: string) => boolean;
  sync?: (directory: string) => void;
}

// One database in the server's existing state directory. Claim and quota
// checks are one transaction, never held across an upstream request.
export async function completeOnce(
  stateDir: string,
  session: string,
  viewing: string,
  stop: object,
  deliver: () => Promise<void>,
  policy: Retention = { limit: 32768, expired: () => false },
): Promise<void> {
  const owner = digest(session);
  const account = digest(policy.account ?? session);
  const key = digest(viewing.toLowerCase());
  const fingerprint = digest(JSON.stringify(stop));
  const { DatabaseSync: Database } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  function open() {
    const db = new Database(path.join(stateDir, "playback-receipts.sqlite"));
    try {
      policy.opened?.(db);
      db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=EXTRA");
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  const db = open();
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS receipts(
        owner TEXT, id TEXT, account TEXT NOT NULL, fingerprint TEXT, confirmed INTEGER DEFAULT 0,
        PRIMARY KEY(owner,id)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_account ON receipts(account);
      BEGIN IMMEDIATE`);
    const existing = db.prepare("SELECT fingerprint,confirmed FROM receipts WHERE owner=? AND id=?").get(owner, key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ApiError(409, "viewing_conflict", "This viewing has different playback data.");
      }
      if (existing.confirmed !== 1) {
        // Even unchanged watch history cannot disprove a successful stop.
        throw new ApiError(409, "viewing_uncertain", "Playback confirmation is unavailable.");
      }
      return;
    }
    const used = db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE owner=?").get(owner);
    if (Number(used?.n) >= (policy.perSession ?? 8192)) {
      throw new ApiError(507, "completion_limit", "Playback receipt storage for this session is full.");
    }
    const full = () => Number(db.prepare("SELECT COUNT(*) AS n FROM receipts").get()?.n) >= policy.limit ||
      Number(db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE account=?").get(account)?.n) >= (policy.perAccount ?? 16384);
    if (full()) {
      const remove = db.prepare("DELETE FROM receipts WHERE owner=?");
      for (const row of db.prepare("SELECT DISTINCT owner FROM receipts").all()) {
        if (typeof row.owner === "string" && row.owner !== owner && policy.expired(row.owner)) {
          remove.run(row.owner);
        }
      }
      if (full()) throw new ApiError(507, "completion_limit", "Playback receipt storage is full.");
    }
    (policy.sync ?? syncDirectory)(path.dirname(stateDir));
    (policy.sync ?? syncDirectory)(stateDir);
    db.prepare("INSERT INTO receipts(owner,id,account,fingerprint) VALUES(?,?,?,?)").run(owner, key, account, fingerprint);
    db.exec("COMMIT");
  } finally {
    db.close();
  }

  function settle(sql: string) {
    const connection = open();
    try {
      return connection.prepare(sql).run(owner, key, fingerprint);
    } finally {
      connection.close();
    }
  }
  try {
    await deliver();
  } catch (error) {
    // Never release a claim on an ambiguous result.
    if (error instanceof UpstreamError && (error.kind === "unauthorized" ||
        (error.kind === "http" && error.status === 429))) {
      settle("DELETE FROM receipts WHERE owner=? AND id=? AND fingerprint=? AND confirmed=0");
    }
    throw error;
  }
  const result = settle("UPDATE receipts SET confirmed=1 WHERE owner=? AND id=? AND fingerprint=? AND confirmed=0");
  if (result.changes !== 1) throw new ApiError(409, "viewing_uncertain", "Playback confirmation is unavailable.");
}
