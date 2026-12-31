import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** How long a held download may be idle in every queue listing before its space
 * is returned. One listing never proves that an add was refused or an import
 * failed. The limit also ends holds whose import failed for good or whose result
 * was missed, so a seeding torrent cannot charge its owner forever. Later
 * progress still counts, through the owner tag or the library. */
export const IDLE_RELEASE_MS = 24 * 60 * 60_000;
/** The most idle time one listing can add, so an outage does not count as idle. */
export const IDLE_STEP_MS = 10 * 60_000;
/** Idle time is saved this often, not on every poll. */
const IDLE_SAVE_MS = 60_000;

/** What one complete queue listing says about a held download. "counted" means the
 * same listing already charges it to the owner as an active torrent; "idle" that
 * it is missing, or neither downloading nor waiting for its import; "unknown" that the listing could not
 * tell: that time does not count, and what came before it does. */
export type HoldState = "counted" | "waiting" | "idle" | "unknown";
/** With the torrent's real size, once that is known. `torrent` is its hash when it
 * is this person's, and `added` when this copy of it was added. */
export interface HoldSighting { state: HoldState; size?: number; torrent?: string; added?: number }

/** The import of a download, as the arr's history will name it. */
export interface ImportEvidence {
  service: "sonarr" | "radarr";
  downloadId: string;
  /** The movie or series, as the library lists it. */
  title?: number;
  /** The library file each movie or episode had before, if any. */
  before?: [id: number, file: number | null][];
  /** Every movie or episode it should import, from which file, when that was first
   * asked for (earlier imports do not count), the size of the file, and whether
   * the history has shown it: a later answer may leave it out. */
  files: [id: number, source: string, since: string, size?: number, landed?: boolean][];
}

/** Everything two records of one import know. Each attempt may bring in a part.
 * The torrent may have been moved in between: the same file then has another path. */
function union(prior: ImportEvidence, next: ImportEvidence): ImportEvidence {
  if (prior.service !== next.service || prior.downloadId !== next.downloadId) return next;
  const files = new Map(next.files.map(file => [JSON.stringify(file.slice(0, 2)), file]));
  const moved = ([id, source, , size]: ImportEvidence["files"][number]) => {
    const same = (file: ImportEvidence["files"][number]) => file[0] === id && file[3] === size && path.posix.basename(file[1]) === path.posix.basename(source);
    const [now, another] = next.files.filter(same);
    return size && now && !another && prior.files.filter(same).length === 1 ? now[1] : source;
  };
  for (const file of prior.files) {
    const [id, , since, size, landed] = file;
    const source = moved(file);
    const key = JSON.stringify([id, source]);
    const other = files.get(key);
    files.set(key, [id, source, other && other[2] < since ? other[2] : since, other?.[3] ?? size, landed || other?.[4]]);
  }
  const before = [...new Map([...next.before ?? [], ...prior.before ?? []])];
  return { ...next, ...(before.length ? { before } : {}), files: [...files.values()] };
}

/** What an answer about one movie or episode was asked for: from which files, since when. */
const expected = ({ files }: ImportEvidence, id: number) =>
  JSON.stringify(files.filter(file => file[0] === id).map(([, source, since]) => [source, since]).sort());

/** The files that landed, by path. One file can hold several episodes. */
const arrivals = ({ files }: ImportEvidence) => new Map(files.filter(file => file[4]).map(([, source, , size]) => [source, size ?? 0]));

/** What a download needs once `landed` bytes of it arrived. */
function needed(landed: number, evidence: ImportEvidence): number {
  const arrived = arrivals(evidence);
  const ahead = new Map(evidence.files.filter(([, source]) => !arrived.has(source)).map(([, source, , size]) => [source, size ?? 0]));
  return [...ahead.values()].reduce((sum, size) => sum + size, landed);
}

/** Files, by path and size, that the library has from one copy of a torrent. */
interface Credit { copy: string; files: [string, number][] }
/** Names one copy of a torrent, which can be deleted and added again. */
export const copyOf = (hash: string, added: number | undefined) => `${hash} ${added}`;
const credited = (saved: unknown) => saved ? JSON.parse(String(saved)) as Credit : undefined;
/** Two answers about one copy add up. Of another copy, nothing is known to have landed. */
const addCredit = (prior: Credit | undefined, next: Credit): Credit =>
  ({ copy: next.copy, files: [...new Map([...prior?.copy === next.copy ? prior.files : [], ...next.files])].sort() });
/** An import after a bare request was credited: what the library had from this copy stays landed. */
function withCredit(evidence: ImportEvidence, credit: Credit | undefined): ImportEvidence {
  if (!credit) return evidence;
  const since = new Date(Number(credit.copy.split(" ")[1])).toISOString();
  const files = evidence.files.map((file): ImportEvidence["files"][number] =>
    credit.files.some(([source, size]) => source === file[1] && size === file[3]) ? [file[0], file[1], since, file[3], true] : file);
  // This attempt may leave out what landed before. Nothing waits for these, so they need no id.
  const rest = credit.files.filter(([source]) => !files.some(file => file[1] === source));
  return { ...evidence, files: [...files, ...rest.map(([source, size]): ImportEvidence["files"][number] => [0, source, since, size, true])] };
}
/** Whether all that was asked for landed. */
const complete = (evidence: ImportEvidence | undefined) => !!evidence?.files.length && evidence.files.every(file => file[4]);
const total = (files: ReadonlyMap<string, number>) => [...files.values()].reduce((sum, size) => sum + size, 0);

/** Reading must not create the file: most installs never hold anything. */
export const hasHolds = (dir: string) => existsSync(path.join(dir, "download-holds.sqlite"));

/** A change between reading queue usage and spending the remaining space
 * invalidates the snapshot. Never wait on network I/O inside a transaction. */
export function downloadHolds(dir: string) {
  // The wait for another process is short because it stops the whole server.
  function transaction<T>(fn: (db: DatabaseSync) => T): T {
    mkdirSync(dir, { recursive: true });
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(path.join(dir, "download-holds.sqlite"));
    try {
      db.exec(`
        PRAGMA busy_timeout=50;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS holds(ticket TEXT PRIMARY KEY, owner TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), landed INTEGER NOT NULL DEFAULT 0, idle INTEGER NOT NULL DEFAULT 0, checked INTEGER, asked INTEGER, import TEXT, credit TEXT);
        CREATE TABLE IF NOT EXISTS joined(ticket TEXT PRIMARY KEY, hold TEXT NOT NULL);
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
  /** Requests of one person that ended up on one torrent share one hold. */
  const holdOf = (db: DatabaseSync, ticket: string) =>
    String(db.prepare("SELECT hold FROM joined WHERE ticket=?").get(ticket)?.hold ?? ticket);
  /** Ends a hold with all its requests. */
  const end = (db: DatabaseSync, hold: string) => {
    const owner = db.prepare("DELETE FROM holds WHERE ticket=? RETURNING owner").get(hold)?.owner;
    if (owner === undefined) return;
    db.prepare("DELETE FROM joined WHERE hold=?").run(hold);
    changed(db, String(owner));
  };
  const generation = (db: DatabaseSync) => Number(db.prepare("SELECT total(value) AS sum FROM revision").get()!.sum);
  return {
    revision: (owner: string) => transaction(db => version(db, owner)),
    /** Changes whenever anyone's held space does. */
    generation: () => transaction(generation),
    reserve(owner: string, ticket: string | undefined, bytes: number, expected: number, check: () => void) {
      return transaction(db => {
        if (version(db, owner) !== expected) return false;
        check();
        if (ticket !== undefined) {
          db.prepare("INSERT INTO holds(ticket,owner,bytes) VALUES(?,?,?)").run(ticket, owner, bytes);
          changed(db, owner);
        }
        return true;
      });
    },
    /** This request got nothing. */
    drop(owner: string, ticket: string) {
      transaction(db => {
        if (!db.prepare("SELECT 1 FROM holds WHERE ticket=? AND owner=?").get(holdOf(db, ticket), owner)) return;
        if (db.prepare("DELETE FROM joined WHERE ticket=?").run(ticket).changes) return;
        const heir = db.prepare("SELECT ticket FROM joined WHERE hold=?").get(ticket)?.ticket;
        if (heir === undefined) {
          end(db, ticket);
          return;
        }
        // Another request still needs the space.
        db.prepare("DELETE FROM joined WHERE ticket=?").run(heir);
        db.prepare("UPDATE joined SET hold=? WHERE hold=?").run(heir, ticket);
        db.prepare("UPDATE holds SET ticket=? WHERE ticket=?").run(heir, ticket);
        changed(db, owner);
      });
    },
    /** Remember an import before it is sent, which starts the idle time again. A retry adds to the attempts before
     * it, since each may bring in a part of the download, even once the part that was known has landed. */
    importing(ticket: string, evidence: ImportEvidence) {
      transaction(db => {
        const hold = holdOf(db, ticket);
        const row = db.prepare("SELECT owner,bytes,landed,import,credit FROM holds WHERE ticket=?").get(hold);
        if (!row) return;
        const saved = row.import;
        const known = saved ? union(JSON.parse(String(saved)) as ImportEvidence, evidence) : withCredit(evidence, credited(row.credit));
        const landed = total(arrivals(known));
        const bytes = Math.max(Number(row.bytes), needed(landed, known));
        db.prepare("UPDATE holds SET import=?, credit=NULL, landed=?, bytes=?, idle=0, checked=NULL WHERE ticket=?")
          .run(JSON.stringify(known), landed, bytes, hold);
        if (landed !== row.landed || bytes !== row.bytes) changed(db, String(row.owner));
      });
    },
    /** Requests without an import of their own, by owner. They may have joined a torrent that was imported before. */
    bare: () => transaction(db => new Map(db.prepare(`SELECT ticket,owner FROM holds WHERE import IS NULL
      UNION SELECT joined.ticket,owner FROM joined JOIN holds ON holds.ticket=hold WHERE import IS NULL`).all()
      .map(row => [String(row.ticket), String(row.owner)]))),
    /** The library has these files, by path and size, of the torrent that a bare request joined.
     * `copy` names that copy of the torrent. Returns false
     * when the queue was listed again since `asked`, so nobody knows if it is still the same one. */
    credit(ticket: string, copy: string, files: ReadonlyMap<string, number>, asked: number) {
      return transaction(db => {
        const hold = holdOf(db, ticket);
        const row = db.prepare("SELECT owner,credit,asked FROM holds WHERE ticket=? AND import IS NULL").get(hold);
        if (!row) return true;
        if (row.asked !== null && asked < Number(row.asked)) return false;
        const known = addCredit(credited(row.credit), { copy, files: [...files] });
        const credit = known.files.length ? JSON.stringify(known) : null;
        if (credit === row.credit) return true;
        db.prepare("UPDATE holds SET credit=?, landed=? WHERE ticket=?").run(credit, total(new Map(known.files)), hold);
        changed(db, String(row.owner));
        return true;
      });
    },
    /** Every import that still has something to bring in, read once however many torrents seed. */
    imports: () => transaction(db => db.prepare("SELECT ticket,import,owner FROM holds WHERE import IS NOT NULL").all()
      .map(row => [String(row.ticket), JSON.parse(String(row.import)) as ImportEvidence, String(row.owner)] as const)
      .filter(([, evidence]) => !complete(evidence))),
    /** The library's own size replaces the held space of the `files` that landed.
     * Each reading adds to what is known by now, since another may have ended, or
     * another attempt begun, while it was made. What was asked for a file must be the
     * same still, or the answer may be about another one. Returns the owners for whom a
     * landed file has no known size. */
    landed(imports: Iterable<readonly [ticket: string, evidence: ImportEvidence, files: ImportEvidence["files"]]>): string[] {
      return transaction(db => {
        const unsized: string[] = [];
        for (const [ticket, evidence, arrived] of imports) {
          const { service, downloadId } = evidence;
          const row = db.prepare("SELECT ticket,owner,bytes,import,landed FROM holds WHERE ticket=? AND import IS NOT NULL").get(ticket);
          const now = row && JSON.parse(String(row.import)) as ImportEvidence;
          if (!now || now.service !== service || now.downloadId !== downloadId) continue;
          for (const file of now.files) {
            if (arrived.some(([id, source]) => id === file[0] && source === file[1]) && expected(now, file[0]) === expected(evidence, file[0])) file[4] = true;
          }
          const sizes = arrivals(now);
          const bytes = Math.max(Number(row.landed), total(sizes));
          const known = JSON.stringify(now);
          if (!complete(now) && [...sizes.values()].includes(0)) unsized.push(String(row.owner));
          if (known === row.import && bytes === row.landed) continue;
          db.prepare("UPDATE holds SET landed=?, import=? WHERE ticket=?").run(bytes, known, ticket);
          changed(db, String(row.owner));
        }
        return unsized;
      });
    },
    /** The library has all of these downloads. Like any import that landed, they stay
     * known while their torrent is listed, in case it downloads again. */
    finished(tickets: Iterable<string>, now: number) {
      transaction(db => {
        for (const ticket of tickets) {
          const row = db.prepare("SELECT ticket,owner,landed,import FROM holds WHERE ticket=?").get(holdOf(db, ticket));
          if (!row) continue;
          const known: ImportEvidence = row.import ? JSON.parse(String(row.import)) : { service: "radarr", downloadId: "", files: [] };
          // A request that joined later never saved which files it waits for.
          if (known.files.length === 0) known.files.push([0, "", new Date(now).toISOString()]);
          if (complete(known)) continue;
          for (const file of known.files) file[4] = true;
          db.prepare("UPDATE holds SET import=?, credit=NULL, landed=? WHERE ticket=?")
            .run(JSON.stringify(known), Math.max(Number(row.landed), total(arrivals(known))), row.ticket!);
          changed(db, String(row.owner));
        }
      });
    },
    /** qBittorrent confirmed that these downloads are gone. */
    release(tickets: Iterable<string>) {
      transaction(db => {
        for (const ticket of tickets) end(db, holdOf(db, ticket));
      });
    },
    /** Records a listing and returns the bytes per owner that it does not count.
     * `doubled` gets the owners of whom it and the library may count a part twice.
     * `asked` is when the listing was requested: one that was overtaken by a later
     * one changes nothing that the later one found. Two requested in the same
     * millisecond have no order, so the larger size stands. `check` gets the
     * generation first, and throws to leave everything as it is. */
    observe(sighting: (ticket: string, owner: string) => HoldSighting | HoldState, now: number, asked = now, check?: (generation: number) => void, doubled = new Set<string>()): Map<string, number> {
      return transaction(db => {
        check?.(generation(db));
        const order = db.prepare("UPDATE holds SET asked=? WHERE ticket=?");
        const mark = db.prepare("UPDATE holds SET idle=?, checked=? WHERE ticket=?");
        const rows = db.prepare("SELECT ticket,owner,bytes,landed,idle,checked,asked,import,credit FROM holds ORDER BY rowid").all();
        const joined = Map.groupBy(db.prepare("SELECT ticket,hold FROM joined").all(), row => String(row.hold));
        const look = (row: (typeof rows)[number]): HoldSighting => {
          const owner = String(row.owner);
          const all = [row, ...joined.get(String(row.ticket)) ?? []].map(({ ticket }): HoldSighting => {
            const sighted = sighting(String(ticket), owner);
            return typeof sighted === "string" ? { state: sighted } : sighted;
          });
          // The torrent may carry the tag of any one of them.
          return all.find(one => one.state === "counted") ?? all.find(one => one.state === "waiting") ??
            all.find(one => one.torrent !== undefined) ?? all[0]!;
        };
        const outstanding = new Map<string, number>();
        const torrents = new Map<string, (typeof rows)[number]>();
        // A newer listing was recorded before this one, so this one decides nothing.
        const overtaken = (row: (typeof rows)[number], { size }: HoldSighting) => {
          const last = row.asked === null ? -Infinity : Number(row.asked);
          return now >= last && (asked < last || (asked === last && size !== undefined && size < Number(row.bytes)));
        };
        const kept: { row: (typeof rows)[number]; sight: HoldSighting }[] = [];
        for (const row of rows) {
          const sight = look(row);
          const key = `${row.owner} ${sight.torrent}`;
          const single = sight.torrent === undefined || overtaken(row, sight);
          const first = single ? undefined : torrents.get(key);
          if (!first) {
            if (!single) torrents.set(key, row);
            kept.push({ row, sight });
            continue;
          }
          // One torrent needs its space once. That stays true whatever a later
          // listing shows, so from now on both requests have one hold.
          const parse = (value: unknown) => JSON.parse(String(value)) as ImportEvidence;
          const known = first.import && row.import ? union(parse(first.import), parse(row.import))
            : first.import || row.import ? parse(first.import ?? row.import) : undefined;
          first.import = known ? JSON.stringify(known) : null;
          const [one, other] = [credited(first.credit), credited(row.credit)];
          const credit = known ? undefined : other ? addCredit(one, other) : one;
          first.credit = credit ? JSON.stringify(credit) : null;
          // What a bare request was credited with is no part of an import.
          first.landed = known ? total(arrivals(known)) : total(new Map(credit?.files));
          first.bytes = Math.max(Number(first.bytes), Number(row.bytes), known ? needed(first.landed, known) : 0);
          first.idle = Math.min(Number(first.idle), Number(row.idle));
          first.checked = null;
          first.asked = first.asked === null ? row.asked! : Math.max(Number(first.asked), Number(row.asked));
          db.prepare("UPDATE holds SET import=?,credit=?,bytes=?,landed=?,idle=?,checked=NULL,asked=? WHERE ticket=?")
            .run(first.import, first.credit, first.bytes, first.landed, first.idle, first.asked, first.ticket!);
          db.prepare("DELETE FROM holds WHERE ticket=?").run(row.ticket!);
          db.prepare("UPDATE joined SET hold=? WHERE hold=?").run(first.ticket!, row.ticket!);
          db.prepare("INSERT INTO joined(ticket,hold) VALUES(?,?)").run(row.ticket!, first.ticket!);
          changed(db, String(row.owner));
        }
        for (const { row, sight } of kept) {
          const { state: seen, torrent: hash, added } = sight;
          const owner = String(row.owner);
          const known = row.import ? JSON.parse(String(row.import)) as ImportEvidence : undefined;
          // The library counts what landed, and the listing an active torrent, which
          // can be less than is known. Together they can also count a part twice: nobody
          // can tell, since what landed may be gone from the library by now.
          const charge = (bytes: number) => {
            // Once all landed, the rest of the torrent is files the library does not take.
            const ahead = complete(known) ? 0 : bytes - Number(row.landed);
            const left = ahead - (seen === "counted" ? sight.size ?? bytes : 0);
            if (left < 0 && seen === "counted" && (complete(known) || Number(row.landed) > 0)) doubled.add(owner);
            if (left > 0) outstanding.set(owner, (outstanding.get(owner) ?? 0) + left);
          };
          if (overtaken(row, sight)) {
            charge(Number(row.bytes));
            continue;
          }
          if (hash !== undefined && row.credit !== null && credited(row.credit)?.copy !== copyOf(hash, added)) {
            // Added again since: this one still has its import ahead.
            row.landed = 0;
            db.prepare("UPDATE holds SET landed=0, credit=NULL WHERE ticket=?").run(row.ticket!);
            changed(db, owner);
          }
          const older = known?.files.filter(file => Date.parse(file[2]) < (added ?? 0)) ?? [];
          if (known && older.length > 0) {
            // Those were asked of a copy that was deleted, so this one brings them again.
            for (const file of older) file.splice(2, 3, new Date(added!).toISOString(), file[3]);
            // Without an id nothing can say that it landed. An import that brings it again will name it.
            known.files = known.files.filter(([id, , , , landed]) => id !== 0 || landed);
            row.landed = total(arrivals(known));
            db.prepare("UPDATE holds SET import=?, landed=? WHERE ticket=?").run(JSON.stringify(known), row.landed, row.ticket!);
            changed(db, owner);
          }
          // A torrent is never smaller than what is known to come from it.
          const size = sight.size === undefined || !known ? sight.size : Math.max(sight.size, needed(Number(row.landed), known));
          // Kept while its torrent is listed, to know what landed if that downloads again.
          const settled = seen === "idle" && hash !== undefined && complete(known);
          // It may seed for weeks and holds nothing, so an older listing can do no harm: save no order.
          if (row.asked !== asked && !settled) order.run(asked, row.ticket!);
          if (seen === "idle" && !settled) {
            const since = row.checked === null ? undefined : now - Number(row.checked);
            const idle = Number(row.idle) + Math.min(Math.max(since ?? 0, 0), IDLE_STEP_MS);
            if (idle >= IDLE_RELEASE_MS) {
              end(db, String(row.ticket));
              continue;
            }
            if (since === undefined || since < 0 || since >= IDLE_SAVE_MS) mark.run(idle, now, row.ticket!);
          } else if (row.checked !== null || (seen !== "unknown" && row.idle !== 0)) {
            mark.run(seen === "unknown" ? row.idle! : 0, null, row.ticket!);
          }
          if (size !== undefined && size !== row.bytes) {
            // It still holds once the torrent has finished.
            db.prepare("UPDATE holds SET bytes=? WHERE ticket=?").run(size, row.ticket!);
            changed(db, owner);
          }
          charge(size ?? Number(row.bytes));
        }
        return outstanding;
      });
    },
  };
}
