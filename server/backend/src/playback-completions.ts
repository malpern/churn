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

  close() {
    this.closed = true;
    return this.worker?.terminate();
  }

  run(job: Operation): Promise<Outcome> {
    if (this.closed || (job.action === "claim" && this.pending.length >= 64)) {
      throw new ApiError(503,"receipts_busy","Playback receipts are busy.");
    }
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
  try {
    let result = await store.run(job);
    if (Array.isArray(result)) {
      const owners = await policy.owners?.();
      const expired = result.filter(id => owners ? !owners.has(id) : policy.expired(id));
      result = await store.run({...job,expired});
    }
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
    if (!policy.store) await store.close();
  }
}
