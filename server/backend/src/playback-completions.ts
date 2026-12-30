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
  const key = digest(viewing.toLowerCase());
  const fingerprint = digest(JSON.stringify(stop));
  const { DatabaseSync: Database } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db: DatabaseSync = new Database(path.join(stateDir, "playback-receipts.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=EXTRA;
      CREATE TABLE IF NOT EXISTS receipts(
        owner TEXT, id TEXT, fingerprint TEXT, confirmed INTEGER DEFAULT 0,
        PRIMARY KEY(owner,id)) WITHOUT ROWID;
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
    const full = () => Number(db.prepare("SELECT COUNT(*) AS n FROM receipts").get()?.n) >= policy.limit;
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
    db.prepare("INSERT INTO receipts(owner,id,fingerprint) VALUES(?,?,?)").run(owner, key, fingerprint);
    db.exec("COMMIT");
    try {
      await deliver();
    } catch (error) {
      // Only explicit rejection permits another attempt. Never time out an
      // active claim or retry an ambiguous stop over a later viewing.
      if (error instanceof UpstreamError && (error.kind === "unauthorized" ||
          (error.status && error.status >= 400 && error.status < 500 && error.status !== 408))) {
        db.prepare("DELETE FROM receipts WHERE owner=? AND id=?").run(owner, key);
      }
      throw error;
    }
    const result = db.prepare("UPDATE receipts SET confirmed=1 WHERE owner=? AND id=?").run(owner, key);
    if (result.changes !== 1) throw new ApiError(409, "viewing_uncertain", "Playback confirmation is unavailable.");
  } finally {
    db.close();
  }
}
