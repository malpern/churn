import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const FILENAME = "connections.json";
const VERSION = 1;

/** A dollar in the unit spending is counted in, so fractions of a cent add up exactly. */
export const MICROS = 1_000_000;
export const DEFAULT_MONTHLY_LIMIT_CENTS = 500;
export const MAX_MONTHLY_LIMIT_CENTS = 10_000;

interface Added {
  addedAt: string;
  addedBy: string;
}

/** How churn gets in to MDBList: a key someone pasted, or a sign-in it renews. */
export type MdblistCredential =
  | { apiKey: string }
  | { accessToken: string; refreshToken: string; expiresAt: number };

export interface ClaudeOptions {
  /** Off until an administrator turns it on, even with a key. */
  enabled: boolean;
  monthlyLimitCents: number;
}

interface State {
  mdblist?: Added & { credential: MdblistCredential };
  claude?: Added & ClaudeOptions & { apiKey: string };
  /** Fetching trailers from YouTube. There is no account: it is only on or off. */
  trailers?: Added;
  /** Kept when Claude is disconnected, so reconnecting can't reset the limit. */
  spend?: { month: string; micros: number };
  /** Connections nobody should be reminded of again, on any device. */
  quiet: string[];
}

/**
 * The optional accounts an administrator connects in Settings, beyond the TMDB
 * key and Home Assistant, which have files of their own. Nothing here is needed
 * for churn to work. Stored 0600 in the state directory; no credential is ever
 * sent to a client.
 */
export interface ConnectionStore {
  mdblist(): State["mdblist"] | undefined;
  connectMdblist(credential: MdblistCredential, addedBy: string): Promise<void>;
  /** A renewed sign-in, unless it was disconnected or replaced meanwhile. */
  renewMdblist(previous: MdblistCredential, credential: MdblistCredential): Promise<void>;
  claude(): State["claude"] | undefined;
  connectClaude(apiKey: string, addedBy: string): Promise<void>;
  setClaudeOptions(options: ClaudeOptions): Promise<void>;
  /** What this month's requests have cost, in millionths of a dollar. */
  spent(): number;
  addSpend(micros: number): Promise<void>;
  trailers(): State["trailers"] | undefined;
  turnOnTrailers(addedBy: string): Promise<void>;
  isQuiet(id: string): boolean;
  quieten(id: string): Promise<void>;
  disconnect(id: "mdblist" | "claude" | "trailers"): Promise<void>;
}

export function createConnectionStore(options: {
  stateDir: string;
  now?: () => Date;
  onWarning?: (message: string) => void;
}): ConnectionStore {
  const filePath = path.join(options.stateDir, FILENAME);
  const now = options.now ?? (() => new Date());
  let state = load(filePath, options.onWarning ?? (() => {}));
  // One change at a time, so two at once can't undo each other.
  let last: Promise<unknown> = Promise.resolve();

  function change(edit: (current: State) => State): Promise<void> {
    const next = last.then(async () => {
      const edited = edit(state);
      if (edited === state) return;
      await mkdir(path.dirname(filePath), { recursive: true });
      const temporary = `${filePath}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: VERSION, ...edited }), { encoding: "utf8", mode: 0o600 });
        await rename(temporary, filePath);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      state = edited;
    });
    last = next.catch(() => {});
    return next;
  }

  const added = (addedBy: string): Added => ({ addedAt: now().toISOString(), addedBy });
  const month = () => now().toISOString().slice(0, 7);

  return {
    mdblist: () => state.mdblist,
    connectMdblist: (credential, addedBy) =>
      change((current) => ({ ...current, mdblist: { ...added(addedBy), credential } })),
    renewMdblist: (previous, credential) =>
      change((current) =>
        current.mdblist?.credential === previous
          ? { ...current, mdblist: { ...current.mdblist, credential } }
          : current),
    claude: () => state.claude,
    connectClaude: (apiKey, addedBy) =>
      change((current) => ({
        ...current,
        claude: {
          enabled: current.claude?.enabled ?? false,
          monthlyLimitCents: current.claude?.monthlyLimitCents ?? DEFAULT_MONTHLY_LIMIT_CENTS,
          ...added(addedBy),
          apiKey,
        },
      })),
    setClaudeOptions: ({ enabled, monthlyLimitCents }) =>
      change((current) =>
        current.claude ? { ...current, claude: { ...current.claude, enabled, monthlyLimitCents } } : current),
    spent: () => (state.spend?.month === month() ? state.spend.micros : 0),
    addSpend: (micros) =>
      change((current) => ({
        ...current,
        spend: {
          month: month(),
          micros: (current.spend?.month === month() ? current.spend.micros : 0) + Math.ceil(micros),
        },
      })),
    trailers: () => state.trailers,
    turnOnTrailers: (addedBy) =>
      change((current) => (current.trailers ? current : { ...current, trailers: added(addedBy) })),
    isQuiet: (id) => state.quiet.includes(id),
    quieten: (id) =>
      change((current) => (current.quiet.includes(id) ? current : { ...current, quiet: [...current.quiet, id] })),
    disconnect: (id) =>
      change((current) => {
        if (!current[id]) return current;
        const { [id]: _, ...rest } = current;
        return rest;
      }),
  };
}

function load(filePath: string, onWarning: (message: string) => void): State {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<State> & { version?: number };
    if (parsed.version !== VERSION) return { quiet: [] };
    const { mdblist, claude, spend, trailers } = parsed;
    const credential = mdblist?.credential as Record<string, unknown> | undefined;
    return {
      ...(typeof credential?.apiKey === "string" ||
      (typeof credential?.accessToken === "string" && typeof credential.refreshToken === "string")
        ? { mdblist }
        : {}),
      ...(typeof claude?.apiKey === "string" && Number.isFinite(claude.monthlyLimitCents)
        ? { claude: { ...claude, enabled: claude.enabled === true } }
        : {}),
      ...(typeof trailers?.addedAt === "string" ? { trailers } : {}),
      ...(typeof spend?.month === "string" && Number.isFinite(spend.micros) ? { spend } : {}),
      quiet: Array.isArray(parsed.quiet) ? parsed.quiet.filter((id) => typeof id === "string") : [],
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Not the error's own text: a JSON error quotes the file, which holds keys.
      onWarning("Could not read connections.json; the optional connections are off.");
    }
    return { quiet: [] };
  }
}
