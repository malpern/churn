import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect, vi } from "vitest";

// Longer than the waits below, which would otherwise be cut off.
vi.setConfig({ testTimeout: 15_000 });

import { transact, ensureStateDirectory } from "../src/playback-database.js";
import { completeOnce, ReceiptStore } from "../src/playback-completions.js";
import { UpstreamError } from "../src/errors.js";

it("keeps concurrent retries separate by pairing and rejects a changed payload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (session: string, position = 5) =>
      completeOnce(dir, session, "viewing", { position }, send);
    const results = await Promise.allSettled([finish("sam"), finish("sam")]);
    expect(results.some(result => result.status === "fulfilled")).toBe(true);
    for (const result of results) if (result.status === "rejected") {
      expect(result.reason).toMatchObject({statusCode:409,code:"viewing_uncertain"});
    }
    await finish("sam");
    expect(send).toHaveBeenCalledTimes(1);
    await expect(finish("sam", 7)).rejects.toMatchObject({ statusCode: 409 });
    await finish("lee");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("distinguishes explicit rejection from a lost upstream response", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (key: string) => completeOnce(dir, "sam", key, { position: 42 }, send);
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "http", "rejected", 429));
    await expect(finish("rejected")).rejects.toMatchObject({ status: 429 });
    await finish("rejected");
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
    await expect(finish("timeout")).rejects.toMatchObject({ kind: "unreachable" });
    await expect(finish("timeout")).rejects.toMatchObject({ code: "viewing_uncertain" });
    expect(send).toHaveBeenCalledTimes(3);
    send.mockRejectedValueOnce(new UpstreamError("jellyfin", "http", "proxy lost response", 499));
    await expect(finish("proxy")).rejects.toMatchObject({ status: 499 });
    await expect(finish("proxy")).rejects.toMatchObject({ code: "viewing_uncertain" });
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("never repeats an ambiguous delivery even when watch state is unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const finish = (key: string) =>
      completeOnce(dir, "sam", key, { position: 42 }, send);
    for (const key of ["lost", "changed"]) {
      send.mockRejectedValueOnce(new UpstreamError("jellyfin", "unreachable", "timeout"));
      await expect(finish(key)).rejects.toMatchObject({ kind: "unreachable" });
    }
    await expect(finish("lost")).rejects.toMatchObject({ statusCode: 409 });
    await expect(finish("changed")).rejects.toMatchObject({ statusCode: 409 });
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("an open delivery cannot be stolen by a competing retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const send = vi.fn(async () => {}).mockImplementationOnce(() => wait);
  const finish = () => completeOnce(dir, "sam", "id", { position: 42 }, send);
  const first = finish();
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 10_000 });
    await expect(finish()).rejects.toMatchObject({ statusCode: 409 });
    expect(send).toHaveBeenCalledOnce();
  } finally {
    release();
    await first;
    await rm(dir, { recursive: true, force: true });
  }
});


it("never delivers before directory durability and rolls back failed preparation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-viewing-"));
  try {
    const send = vi.fn(async () => {});
    const sync = vi.fn((folder: string) => {
      if (folder === dir) throw new Error("unwritable");
    });
    await expect(completeOnce(dir, "sam", "key", {}, send, {
      limit: 10, expired: () => false, store: new class extends ReceiptStore {
        override async run(job: Parameters<typeof transact>[0]) { return transact(job, sync).result; }
      }(),
    })).rejects.toThrow("unwritable");
    expect(sync).toHaveBeenCalledWith(dir);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    await completeOnce(dir, "sam", "key", {}, send);
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("enforces a global quota without displacing a live session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-quota-"));
  try {
    const send = vi.fn(async () => {});
    const policy = { limit: 1, expired: (_hash: string) => false };
    const finish = (id: string) => completeOnce(dir, id, "same", {}, send, policy);
    await finish("first");
    await expect(finish("second")).rejects.toMatchObject({ statusCode: 507 });
    await finish("first");
    policy.expired = () => true;
    await finish("second");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reserves space for other sessions without losing confirmations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-reserved-"));
  try {
    const send = vi.fn(async () => {});
    const policy = { limit: 4, perSession: 1, expired: () => false };
    const finish = (owner: string, key: string) => completeOnce(dir, owner, key, {}, send, policy);
    await finish("sam", "a");
    await expect(finish("sam", "b")).rejects.toMatchObject({ statusCode: 507 });
    await finish("sam", "a");
    await finish("lee", "a");
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("holds no database handles during concurrent upstream stops", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-handles-"));
  const store = new ReceiptStore();
  const closed: boolean[] = [];
  vi.spyOn(store,"run").mockImplementation(async job => {
    const transaction = transact(job);
    closed.push(transaction.closed);
    return transaction.result;
  });
  const send = vi.fn(() => wait);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const pending = ["a", "b"].map(id => completeOnce(dir, "sam", id, {}, send, {
    store, limit: 10, expired: () => false,
  }));
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 10_000 });
    expect(closed).toEqual([true,true]);
  } finally {
    release();
    await Promise.all(pending);
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import { createMemorySessionStore, hashSessionId } from "../src/auth.js";
import { writeFile } from "node:fs/promises";

it.each([1,2])("retains receipts if storage sync %i fails", async step => {
  const stateDir = await mkdtemp(join(tmpdir(),"churn-durability-"));
  const paths: string[] = [];
  const store = createMemorySessionStore({stateDir, ttlMs:60000, sweepIntervalMs:0,
    syncReceiptState: async (file:string) => {
      paths.push(file);
      if (paths.length === step) throw Error("disk unavailable");
    },
  });
  try {
    store.create({id:"1", name:"Sam", isAdmin:false},"token");
    await store.flush();
    expect(await store.receiptOwners()).toBeUndefined();
    expect(paths).toEqual([join(stateDir,"auth-state.json"),stateDir].slice(0,step));
  } finally {
    await store.close();
    await rm(stateDir,{recursive:true,force:true});
  }
});

it("retains playback owners until revocation is durable", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "churn-owners-"));
  const store = createMemorySessionStore({ stateDir, ttlMs: 60000, sweepIntervalMs: 0, flushDebounceMs: 60000 });
  try {
    const pair = () => store.create({id:"1", name:"Sam", isAdmin:false}, "token").cookieValue;
    const old = pair();
    await store.flush();
    store.destroy(old);
    const live = pair();
    const pending = pair();
    const collecting = store.receiptOwners();
    store.destroy(pending);
    expect((await collecting)?.has(hashSessionId(pending))).toBe(true);
    expect(await store.receiptOwners()).toEqual(new Set([old,live].map(hashSessionId)));
    await store.flush();
    expect(await store.receiptOwners()).toEqual(new Set([hashSessionId(live)]));
    await writeFile(join(stateDir, "auth-state.json"), "{");
    expect(await store.receiptOwners()).toBeUndefined();
  } finally {
    await store.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

it("limits all pairings of the same viewer together and prunes only durable revocations", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "churn-pairings-"));
  const store = createMemorySessionStore({stateDir, ttlMs: 60000, sweepIntervalMs: 0, flushDebounceMs: 60000});
  try {
    const pair = (id: string) => store.create({id, name:id, isAdmin:false}, "token").cookieValue;
    const first = pair("sam"), second = pair("sam"), third = pair("sam"), lee = pair("lee");
    await store.flush();
    const send = vi.fn(async () => {});
    const finish = (session: string) => {
      const policy = {
        account: store.get(session)!.user.id, perAccount: 2, limit: 3,
        owners: () => store.receiptOwners(), expired: () => false,
      };
      return completeOnce(stateDir, session, "id", {}, send, policy);
    };
    await finish(first);
    await finish(second);
    await expect(finish(third)).rejects.toMatchObject({ statusCode: 507 });
    await finish(lee);
    store.destroy(second);
    await expect(finish(third)).rejects.toMatchObject({ statusCode: 507 });
    await store.flush();
    await finish(third);
    await finish(first);
    await finish(lee);
    expect(send).toHaveBeenCalledTimes(4);
  } finally {
    await store.close();
    await rm(stateDir, {recursive:true, force:true});
  }
});

it("allows other requests to run while the database is locked", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-busy-"));
  const {DatabaseSync} = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const store = new ReceiptStore();
  const policy = { store, limit: 10, expired: () => false };
  const lock = new DatabaseSync(join(dir, "playback-receipts.sqlite"));
  try {
    await completeOnce(dir, "sam", "warm", {}, async () => {}, policy);
    lock.exec("BEGIN IMMEDIATE");
    const send = vi.fn(async () => {});
    const deliver = () => completeOnce(dir, "sam", "viewing", {}, send, policy);
    let settled = false;
    const blocked = deliver().finally(() => { settled = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    await expect(blocked).rejects.toThrow(/locked/);
    expect(send).not.toHaveBeenCalled();
    lock.close();
    await deliver();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    if (lock.isOpen) lock.close();
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it("bounds pruning while session persistence is stalled", async () => {
  const dir = await mkdtemp(join(tmpdir(),"churn-blocked-"));
  const store = new ReceiptStore();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const owners = vi.fn(async () => { await wait; return undefined; });
  const policy = { store, owners, expired: () => false, limit: 1 };
  const finish = (id:string) => completeOnce(dir,id,id,{},async()=>{},policy);
  await finish("first");
  const run = vi.spyOn(store,"run");
  const first = finish("waiting").catch(e => e.statusCode);
  let next: Promise<unknown> | undefined;
  try {
    await vi.waitFor(() => expect(owners).toHaveBeenCalledOnce(), { timeout: 10_000 });
    run.mockClear();
    next = finish("next").catch(e => e.statusCode);
    expect(await next).toBe(503);
    expect(run).toHaveBeenCalledOnce();
    expect(Array.isArray(await run.mock.results[0]!.value)).toBe(false);
    expect(owners).toHaveBeenCalledOnce();
  } finally {
    release();
    await Promise.all([first,next]);
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it("initializes storage before the first session flush", async () => {
  const dir = await mkdtemp(join(tmpdir(),"fresh-"));
  try {
    const send = vi.fn(async()=>{});
    await completeOnce(join(dir,"state"),"session","view",{},send);
    expect(send).toHaveBeenCalledOnce();
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it("keeps a revoked owner's in-flight delivery until confirmation", async () => {
  const dir = await mkdtemp(join(tmpdir(),"active-"));
  const store = new ReceiptStore();
  const policy = {store,limit:1,expired:()=>true};
  try {
    const next = () => completeOnce(dir,"new","view",{},async()=>{},policy);
    await completeOnce(dir,"old","view",{},async()=>{
      await expect(next()).rejects.toMatchObject({statusCode:507});
    },policy);
    await next();
  } finally {
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it("fails closed until a nested state's outer directory is durable", async () => {
  const dir = await mkdtemp(join(tmpdir(),"nested-"));
  const send = vi.fn(async()=>{});
  const store = new ReceiptStore();
  vi.spyOn(store,"run").mockImplementation(async job => transact(job,folder=>{
    if (folder === dir) throw Error("outer sync");
  }).result);
  try {
    const deliver = () => completeOnce(join(dir,"one","two","three"),"sam","key",{},send,{store,limit:10,expired:()=>false});
    await expect(deliver()).rejects.toThrow("outer sync");
    await expect(deliver()).rejects.toThrow("outer sync");
    expect(send).not.toHaveBeenCalled();
  } finally {
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it.each([8,32])("restores capacity after reaching the %i request limit", async count => {
  const dir = await mkdtemp(join(tmpdir(),"capacity-"));
  const store = new ReceiptStore();
  const policy = {store,limit:100,expired:()=>false};
  const owner = (i:number) => count === 8 ? "sam" : String(i);
  let release!: () => void;
  const gate = new Promise<void>(resolve=>{ release=resolve; });
  const send = vi.fn(()=>gate);
  const pending = Array.from({length:count},(_,i)=>completeOnce(dir,owner(i),String(i),{},async()=>{
    await send();
    if (!i) throw Error("delivery failed");
  },policy));
  const results = Promise.allSettled(pending);
  try {
    await expect(completeOnce(dir,owner(count),"extra",{},send,policy)).rejects.toMatchObject({statusCode:503});
    release();
    expect((await results).filter(r=>r.status==="rejected")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(count);
    await completeOnce(dir,owner(count),"extra",{},send,policy);
    expect(send).toHaveBeenCalledTimes(count+1);
  } finally {
    release();
    await results;
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

it("does not require read access above an existing state directory", async () => {
  const dir = await mkdtemp(join(tmpdir(),"boundary-"));
  try {
    const result = transact({stateDir:dir,owner:"owner",account:"account",action:"claim",
      fingerprint:"stop",key:"key",limit:1,perSession:1,perAccount:1},folder=>{
      if (folder !== dir) throw Error("ancestor is traversal-only");
    });
    expect(result.result).toBe("deliver");
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it("reads durable sessions once for a multi-page pruning pass",async()=>{
  const store = new ReceiptStore();
  const owners = vi.fn(async()=>undefined);
  vi.spyOn(store,"run").mockImplementation(async job=>{
    if (!job.page) return job.expired ? "full" : "global";
    return job.page.after ? ["z"] : Array.from({length:256},(_,n)=>String(n).padStart(3,"0"));
  });
  try {
    await expect(completeOnce("unused","session","view",{},async()=>{},
      {store,limit:512,expired:()=>false,owners})).rejects.toMatchObject({statusCode:507});
    expect(owners).toHaveBeenCalledOnce();
  } finally { await store.close(); }
});


it("rejects a regular file as a state directory",async()=>{
  const dir = await mkdtemp(join(tmpdir(),"state-file-"));
  try {
    const file = join(dir,"file");
    await writeFile(file,"content");
    expect(()=>ensureStateDirectory(file)).toThrow("not a directory");
  } finally { await rm(dir,{recursive:true,force:true}); }
});

it("rechecks capacity if another delivery was rejected during pruning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-released-"));
  const store = new ReceiptStore();
  try {
    const policy = { limit: 1, store, expired: () => false };
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = completeOnce(dir, "first", "old", {}, async () => {
      entered.resolve();
      await release.promise;
      throw new UpstreamError("jellyfin", "http", "rejected", 429);
    }, policy);
    await Promise.race([entered.promise, first]);
    const send = vi.fn(async () => {});
    await completeOnce(dir, "second", "new", {}, send, {
      ...policy,
      owners: async () => {
        release.resolve();
        await expect(first).rejects.toMatchObject({ status: 429 });
        return undefined;
      },
    });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("retries publishing a populated directory before delivering its first stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "churn-publication-"));
  const stateDir = join(dir, "state");
  const { existsSync, writeFileSync } = await import("node:fs");
  const store = new ReceiptStore();
  const send = vi.fn(async () => {});
  let blocked = true;
  vi.spyOn(store, "run").mockImplementation(async job => transact(job, parent => {
    if (parent === dir && existsSync(stateDir) && blocked) {
      writeFileSync(join(stateDir, "another-writer"), "data");
      throw Error("publication failed");
    }
  }).result);
  const deliver = () => completeOnce(stateDir, "sam", "key", {}, send, { store, limit: 10, expired: () => false });
  try {
    await expect(deliver()).rejects.toThrow("publication failed");
    await expect(deliver()).rejects.toThrow("publication failed");
    expect(send).not.toHaveBeenCalled();
    blocked = false;
    await deliver();
    expect(send).toHaveBeenCalledOnce();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it.each([false, true])("leaves unrelated publication directories intact (populated: %s)", async populated => {
  const { createHash } = await import("node:crypto");
  const { mkdir, readdir, writeFile } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "churn-marker-"));
  const state = join(dir, "state");
  const marker = join(dir, ".churn-publishing-" + createHash("sha256").update("state").digest("hex"));
  try {
    await mkdir(state);
    await mkdir(marker);
    if (populated) await writeFile(join(marker, "other"), "other");
    ensureStateDirectory(state);
    expect(await readdir(marker)).toEqual(populated ? ["other"] : []);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
