import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { statSync, lstatSync, mkdirSync, rmdirSync, openSync, fsyncSync, closeSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export interface Operation {
  stateDir: string;
  owner: string;
  account: string;
  key: string;
  fingerprint: string;
  action: "claim" | "confirm" | "release";
  limit: number;
  perAccount: number;
  perSession: number;
  expired?: string[];
  page?: { scope: "account" | "global"; after: string };
}

export type Outcome = "deliver" | "confirmed" | "conflict" | "uncertain" | "full" | "account" | "global" | string[];

function syncDirectory(dir: string) {
  const fd = openSync(dir,"r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function run(db: DatabaseSync, job: Operation, sync: typeof syncDirectory): Outcome {
  const { owner, account, key, fingerprint, action } = job;
  db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=EXTRA");
  if (job.page) {
    const rows = job.page.scope === "account"
      ? db.prepare("SELECT DISTINCT owner FROM receipts WHERE account=? AND owner>? ORDER BY owner LIMIT 256").all(account,job.page.after)
      : db.prepare("SELECT DISTINCT owner FROM receipts WHERE owner>? ORDER BY owner LIMIT 256").all(job.page.after);
    return rows.map(row => String(row.owner));
  }
  if (action !== "claim") {
    const sql = action === "release" ? "DELETE FROM receipts" : "UPDATE receipts SET confirmed=1";
    const result = db.prepare(sql + " WHERE owner=? AND id=? AND fingerprint=? AND confirmed=0").run(owner,key,fingerprint);
    return result.changes === 1 ? "confirmed" : "uncertain";
  }
  db.exec(`CREATE TABLE IF NOT EXISTS receipts(
    owner TEXT, id TEXT, account TEXT NOT NULL, fingerprint TEXT, confirmed INTEGER DEFAULT 0,
    PRIMARY KEY(owner,id)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS by_account ON receipts(account);
    BEGIN IMMEDIATE`);
  const existing = db.prepare("SELECT fingerprint,confirmed FROM receipts WHERE owner=? AND id=?").get(owner,key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) return "conflict";
    return existing.confirmed === 1 ? "confirmed" : "uncertain";
  }
  if (Number(db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE owner=?").get(owner)?.n) >= job.perSession) return "full";
  if (job.expired) {
    const remove = db.prepare("DELETE FROM receipts WHERE owner=?");
    for (const id of job.expired) if (id !== owner) remove.run(id);
  }
  if (Number(db.prepare("SELECT COUNT(*) AS n FROM receipts WHERE account=?").get(account)?.n) >= job.perAccount)
    return job.expired ? "full" : "account";
  if (Number(db.prepare("SELECT COUNT(*) AS n FROM receipts").get()?.n) >= job.limit)
    return job.expired ? "full" : "global";
  sync(job.stateDir);
  db.prepare("INSERT INTO receipts(owner,id,account,fingerprint) VALUES(?,?,?,?)").run(owner,key,account,fingerprint);
  db.exec("COMMIT");
  return "deliver";
}

// Publish a marker before mkdir so another initializer cannot accept a
// populated but unpublished directory after a failed parent sync. Established
// storage only needs traversal permission on its parent.
export function ensureStateDirectory(directory: string, sync = syncDirectory) {
  const target = path.resolve(directory);
  const parent = path.dirname(target);
  const key = createHash("sha256").update(path.basename(target)).digest("hex");
  const marker = path.join(parent, ".churn-publishing-" + key);
  const existing = statSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory()) throw Error("State path is not a directory");
  // Never remove a sibling we did not create. A marker left by a crash
  // requires another sync, but no ownership inference or cleanup.
  let created;
  if (existing) {
    if (!lstatSync(marker, { throwIfNoEntry: false })?.isDirectory()) return;
  } else {
    if (parent === target) throw Error("State directory unavailable");
    ensureStateDirectory(parent, sync);
    for (const folder of [marker, target]) {
      try {
        mkdirSync(folder, { mode: 0o700 });
        if (folder === marker) created = lstatSync(marker, { bigint: true });
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(folder).isDirectory()) throw error;
      }
    }
  }
  sync(parent);
  if (!created) return;
  const current = lstatSync(marker, { bigint: true, throwIfNoEntry: false });
  if (!current?.isDirectory() || current.dev !== created.dev || current.ino !== created.ino) return;
  try { rmdirSync(marker); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function transact(job: Operation, sync = syncDirectory) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  ensureStateDirectory(job.stateDir,sync);
  const db = new DatabaseSync(path.join(job.stateDir,"playback-receipts.sqlite"));
  let result: Outcome;
  try { result = run(db,job,sync); } finally { db.close(); }
  return { result, closed: !db.isOpen };
}

if (workerData === "receipts") parentPort!.on("message", (job: Operation) => {
  try { parentPort!.postMessage(transact(job)); }
  catch (error) { parentPort!.postMessage({ error }); }
});
