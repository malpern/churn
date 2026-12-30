import { parentPort, workerData } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";
import { mkdirSync, openSync, fsyncSync, closeSync } from "node:fs";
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
  // A previous attempt may have created the tree and then failed to
  // flush it. Recheck the complete chain, including on retry.
  const dirs = [path.resolve(job.stateDir)];
  while (path.dirname(dirs[0]!) !== dirs[0]) dirs.unshift(path.dirname(dirs[0]!));
  for (const dir of dirs) sync(dir);
  db.prepare("INSERT INTO receipts(owner,id,account,fingerprint) VALUES(?,?,?,?)").run(owner,key,account,fingerprint);
  db.exec("COMMIT");
  return "deliver";
}

export function transact(job: Operation, sync = syncDirectory) {
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  mkdirSync(job.stateDir,{recursive:true,mode:0o700});
  const db = new DatabaseSync(path.join(job.stateDir,"playback-receipts.sqlite"));
  let result: Outcome;
  try { result = run(db,job,sync); } finally { db.close(); }
  return { result, closed: !db.isOpen };
}

if (workerData === "receipts") parentPort!.on("message", (job: Operation) => {
  try { parentPort!.postMessage(transact(job)); }
  catch (error) { parentPort!.postMessage({ error }); }
});
