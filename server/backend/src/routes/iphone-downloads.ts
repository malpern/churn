import { randomUUID } from "node:crypto";
import { readFileSync, renameSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { type AuthContext, requireAuth, type SessionStore } from "../auth.js";
import { ApiError } from "../errors.js";

function movieId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

function receipt(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
}

interface RequestEntry { id: string; itemId: string; created: number }
interface Phone {
  id: string;
  userId: string;
  device: string;
  seen: number;
  requests: RequestEntry[];
}

/** Only IDs cross devices. The receiving iPhone resolves them against its own
 * authenticated movie library and uses its normal offline player. */
export function registerIPhoneDownloads(app: FastifyInstance, sessions: SessionStore, stateDir: string,
                                          now = Date.now, staged?: () => Promise<void>): void {
  const file = path.join(stateDir, "iphone-downloads.json");
  let phones: Phone[] = [];
  let available = true;
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(data) || !data.every(p => receipt(p?.id) && Number.isFinite(p.seen) &&
      typeof p.device === "string" && p.device.trim() && typeof p.userId === "string" && p.userId.trim() && Array.isArray(p.requests) && p.requests.length <= 50 &&
      p.requests.every((r: RequestEntry) => receipt(r?.id) && movieId(r.itemId)
        && Number.isFinite(r.created))
      && new Set(p.requests.map((r: RequestEntry) => r.id)).size === p.requests.length
      && new Set(p.requests.map((r: RequestEntry) => r.itemId)).size === p.requests.length)) throw new Error("Invalid inbox");
    if (new Set(data.map((p: Phone) => p.id)).size !== data.length ||
        new Set(data.map((p: Phone) => p.device)).size !== data.length) {
      throw new Error("Duplicate phone");
    }
    phones = data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      available = false;
      app.log.error("Cannot read iPhone downloads. Leaving the queue file untouched.");
    }
  }
  const lifetime = 14 * 86400_000;
  // An offline sign-out cannot revoke its pairing immediately. Stop
  // offering idle destinations until they check in again.
  // Persist at most hourly. In between, remember the newest heartbeat
  // without rewriting the queue file on every thirty-second poll.
  const heartbeats = new Map<string, number>();
  const recent = (p: Phone) => now() - (heartbeats.get(p.id) ?? p.seen) < 30 * 86400_000;
  function active(p: Phone) {
    const record = sessions.getByDevice(p.device);
    return record?.kind === "device" && record.deviceKind === "phone" && record.user.id === p.userId;
  }
  // Serialize enqueue, receipt and cancellation. Publish only durable edits.
  let pending = Promise.resolve();
  function edit<T>(validate: (next: Phone[]) => void, action: (next: Phone[]) => T, publish?: (value: T) => void): Promise<T> {
    const result = pending.then(async () => {
      const next = phones.filter(active).map(p => ({
        ...p, requests: p.requests.filter(r => now() - r.created < lifetime).map(r => ({ ...r })),
      }));
      const value = action(next);
      if (JSON.stringify(next) !== JSON.stringify(phones)) {
        const tmp = file + "." + randomUUID();
        try {
          await writeFile(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx", flush:true });
          if (staged) await staged();
          // No yield between the last authorization check and publication.
          validate(next);
          renameSync(tmp, file);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => undefined);
          throw error;
        }
        phones = next;
        const activeIds = new Set(next.map(p => p.id));
        for (const id of heartbeats.keys()) if (!activeIds.has(id)) heartbeats.delete(id);
      }
      publish?.(value);
      return value;
    });
    pending = result.then(() => {}, () => {});
    return result;
  }

  // Flush coalesced check-ins on a normal server update.
  app.addHook("onClose", async () => {
    await pending;
    if (!available || !heartbeats.size) return;
    await edit(() => {}, next => {
      for (const phone of next) phone.seen = heartbeats.get(phone.id) ?? phone.seen;
    });
  });

  function check(auth: AuthContext, kind: "computer" | "phone") {
    if (!available) throw new ApiError(503, "unavailable", "The iPhone queue is unavailable");
    const current = sessions.get(auth.sessionId);
    if (!current || current.deviceId !== auth.deviceId || current.user.id !== auth.user.id) {
      throw new ApiError(401, "unauthorized", "Sign in again");
    }
    if (current.kind !== "device" || current.deviceKind !== kind || auth.kind !== "device" || auth.deviceKind !== kind) {
      throw new ApiError(403, "forbidden", "Use a paired " + kind);
    }
  }

  app.get("/api/iphone-downloads", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    check(auth, "computer");
    await pending;
    check(auth, "computer");
    return { phones: phones.filter(p => p.userId === auth.user.id && active(p) && recent(p)).map(p => ({
      id: p.id, name: sessions.getByDevice(p.device)?.deviceName || "iPhone",
    })) };
  });

  app.post<{ Body: unknown }>("/api/iphone-downloads", async (request, reply) => {
    const auth = requireAuth(request);
    check(auth, "computer");
    const body = request.body as { phoneId?: unknown; itemIds?: unknown } | null;
    const ids = body?.itemIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 ||
        !ids.every(movieId)) {
      throw new ApiError(400, "invalid_items", "Choose up to 50 movies");
    }
    await edit(next => {
      check(auth, "computer");
      const target=next.find(p=>p.id===body?.phoneId && p.userId===auth.user.id);
      if (!target || !active(target) || !recent(target)) throw new ApiError(404,"not_found","Choose a signed-in iPhone");
    }, next => {
      check(auth, "computer");
      const phone = next.find(p => p.id === body?.phoneId && p.userId === auth.user.id && recent(p));
      if (!phone) throw new ApiError(404, "not_found", "Choose a signed-in iPhone");
      for (const itemId of ids) {
        const existing = phone.requests.find(r => r.itemId === itemId);
        if (existing) {
          existing.id = randomUUID();
          existing.created = now();
        } else {
          phone.requests.push({ id: randomUUID(), itemId, created: now() });
        }
      }
      if (phone.requests.length > 50) throw new ApiError(409, "queue_full", "Open Churn on the iPhone to process queued movies");
    });
    return reply.code(204).send();
  });

  // The app registers only on iPhone. Acknowledge exact request IDs, so an
  // old receipt can never remove a subsequent request for the same movie.
  app.post<{ Body: unknown }>("/api/iphone-downloads/inbox", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = requireAuth(request);
    check(auth, "phone");
    const received = (request.body as { received?: unknown } | null)?.received;
    if (!Array.isArray(received) || received.length > 50 ||
        !received.every(receipt)) {
      throw new ApiError(400, "invalid_receipt", "Expected request IDs");
    }
    const result = await edit(()=>check(auth,"phone"), next => {
      check(auth, "phone");
      let phone = next.find(p => p.device === auth.deviceId && p.userId === auth.user.id);
      if (!phone) {
        phone = { id: randomUUID(), userId: auth.user.id, device: auth.deviceId, seen: now(), requests: [] };
        next.push(phone);
      }
      const seen = now();
      if (seen - phone.seen >= 3600_000) phone.seen = seen;
      phone.requests = phone.requests.filter(r => !received.includes(r.id));
      return { phoneId: phone.id, requests: phone.requests };
    }, value => { heartbeats.set(value.phoneId, now()); });
    check(auth,"phone");
    const cutoff = now() - lifetime;
    return { phoneId: result.phoneId, requests: result.requests
      .filter(r => r.created > cutoff).map(({id,itemId}) => ({id,itemId})) };
  });
}
