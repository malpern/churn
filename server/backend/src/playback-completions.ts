import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { ApiError, UpstreamError } from "./errors.js";
import type { Operation, Outcome } from "./playback-database.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// One serial worker per server. Each transaction closes before replying.
// The queue never holds a transaction while awaiting Jellyfin or session data.
export class ReceiptStore {
  private worker?: Worker;
  private pending: {resolve: (value: Outcome) => void; reject: (error: Error) => void}[] = [];
  private closed = false;
  private pruning = false;
  private active = 0;
  private counts = new Map<string, number>();

  private admitted = new Set<Operation>();

  admit(job: Operation) {
    const {account} = job;
    const count = this.counts.get(account) ?? 0;
    if (this.closed || count >= 8 || this.active >= 32) throw this.busy();
    this.counts.set(account, count + 1);
    this.admitted.add(job);
    this.active++;
    return () => {
      this.admitted.delete(job);
      this.active--;
      const left = this.counts.get(account)! - 1;
      if (left) this.counts.set(account, left);
      else this.counts.delete(account);
    };
  }

  private busy() {
    return new ApiError(503,"receipts_busy","Playback receipts are busy.");
  }

  async claim(job: Operation, policy: Retention) {
    const result = await this.run(job);
    if (result !== "account" && result !== "global") return result;
    if (this.pruning) throw this.busy();
    this.pruning = true;
    try {
      let after = "";
      // Collect only under the pruning guard. Take a single durable
      // session snapshot after the last page, never before it.
      const candidates: string[] = [];
      for (let scanned = 0; scanned < job.limit; scanned += 256) {
        const page = await this.run({...job,page:{scope:result,after}});
        if (!Array.isArray(page) || !page.length) break;
        candidates.push(...page);
        if (page.length < 256) break;
        after = page[page.length-1]!;
      }
      const owners = await policy.owners?.();
      const active = new Set(Array.from(this.admitted, task => task.owner));
      const expired = candidates.filter(id => !active.has(id) && (owners ? !owners.has(id) : policy.expired(id)));
      // A rejected delivery can release capacity while we read the session snapshot.
      return await this.run({...job,expired});
    } finally {
      this.pruning = false;
    }
  }

  close() {
    this.closed = true;
    return this.worker?.terminate();
  }

  run(job: Operation): Promise<Outcome> {
    if (this.closed) throw this.busy();
    if (!this.worker) {
      const source = import.meta.url.endsWith(".ts") ? "./playback-database.ts" : "./playback-database.js";
      const worker = this.worker = new Worker(new URL(source, import.meta.url), {workerData: "receipts"});
      worker.unref();
      const failed = (error: Error) => {
        if (worker !== this.worker) return;
        this.worker = undefined;
        for (const task of this.pending.splice(0)) task.reject(error);
      };
      worker.on("error",failed);
      worker.on("exit",() => failed(new Error("Receipt worker stopped")));
      worker.on("message", ({result,error,closed}) => {
        if (worker !== this.worker) return;
        const task = this.pending.shift()!;
        if (error || !closed) task.reject(error ?? new Error("Receipt connection still open"));
        else task.resolve(result);
        if (!this.pending.length) worker.unref();
      });
    }
    return new Promise((resolve,reject) => {
      this.worker!.postMessage(job);
      this.worker!.ref();
      this.pending.push({resolve,reject});
    });
  }
}

interface Retention {
  limit: number;
  account?: string;
  perAccount?: number;
  perSession?: number;
  expired: (sessionHash: string) => boolean;
  owners?: () => Promise<ReadonlySet<string> | undefined>;
  store?: ReceiptStore;
}

export async function completeOnce(
  stateDir: string, session: string, viewing: string, stop: object, deliver: () => Promise<void>,
  policy: Retention = { limit: 32768, expired: () => false },
): Promise<void> {
  const store = policy.store ?? new ReceiptStore();
  const job: Operation = {
    action:"claim", stateDir, owner:digest(session), account:digest(policy.account ?? session),
    key:digest(viewing.toLowerCase()), fingerprint:digest(JSON.stringify(stop)),
    limit:policy.limit, perSession:policy.perSession ?? 8192, perAccount:policy.perAccount ?? 16384,
  };
  const release = store.admit(job);
  try {
    const result = await store.claim(job,policy);
    if (result === "confirmed") return;
    if (result === "full") throw new ApiError(507,"completion_limit","Playback receipt storage is full.");
    if (result === "conflict") throw new ApiError(409,"viewing_conflict","This viewing has different playback data.");
    if (result !== "deliver") throw new ApiError(409,"viewing_uncertain","Playback confirmation is unavailable.");
    try {
      await deliver();
    } catch (error) {
      if (error instanceof UpstreamError && (error.kind === "unauthorized" || (error.kind === "http" && error.status === 429))) {
        await store.run({...job,action:"release"});
      }
      throw error;
    }
    if (await store.run({...job,action:"confirm"}) !== "confirmed") {
      throw new ApiError(409,"viewing_uncertain","Playback confirmation is unavailable.");
    }
  } finally {
    release();
    if (!policy.store) await store.close();
  }
}
