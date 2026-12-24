import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { HomeAssistantSignIn } from "./upstream/home-assistant-sign-in.js";

const FILENAME = "home-assistant.json";
const VERSION = 1;

/** An Apple TV as Home Assistant knows it. */
export interface HomeAssistantTv {
  /** Home Assistant's entity id, e.g. `media_player.living_room`. */
  id: string;
  name: string;
}

/** How churn gets in: a sign-in it renews, or a long-lived token someone pasted. */
export type HomeAssistantCredential = HomeAssistantSignIn | { token: string };

/**
 * The optional Home Assistant an administrator connects in Settings, so churn
 * can open its Apple TV app. Off until one is connected and a TV is chosen.
 * Stored 0600 in the state directory; the credential is never sent to any client.
 */
export interface HomeAssistantRecord {
  address: string;
  credential: HomeAssistantCredential;
  addedAt: string;
  addedBy: string;
  /** The TVs churn may use. None means off. */
  tvs: HomeAssistantTv[];
}

export interface HomeAssistantStore {
  get(): HomeAssistantRecord | null;
  connect(address: string, credential: HomeAssistantCredential, addedBy: string): Promise<void>;
  chooseTvs(tvs: HomeAssistantTv[]): Promise<void>;
  clear(): Promise<void>;
}

export const TV_ID_PATTERN = /^media_player\.[a-z0-9_]+$/;

export function createHomeAssistantStore(options: {
  stateDir: string;
  now?: () => Date;
  onWarning?: (message: string) => void;
}): HomeAssistantStore {
  const filePath = path.join(options.stateDir, FILENAME);
  const now = options.now ?? (() => new Date());
  let record = load(filePath, options.onWarning ?? (() => {}));
  // One change at a time, so two at once can't undo each other.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const next = last.then(work, work);
    last = next.catch(() => {});
    return next;
  };

  async function save(next: HomeAssistantRecord): Promise<void> {
    await mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.tmp`;
    const { credential, ...rest } = next;
    await writeFile(temporary, JSON.stringify({ version: VERSION, ...rest, ...credential }), {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, filePath);
    record = next;
  }

  return {
    get() {
      return record ? { ...record, tvs: record.tvs.map((tv) => ({ ...tv })) } : null;
    },
    connect: (address, credential, addedBy) =>
      inTurn(() =>
        save({
          address,
          credential,
          addedAt: now().toISOString(),
          addedBy,
          // Connecting the same Home Assistant again keeps the TVs chosen.
          tvs: record?.address === address ? record.tvs : [],
        }),
      ),
    chooseTvs: (tvs) =>
      inTurn(async () => {
        if (record) await save({ ...record, tvs });
      }),
    clear: () =>
      inTurn(async () => {
        await rm(filePath, { force: true });
        record = null;
      }),
  };
}

function load(filePath: string, onWarning: (message: string) => void): HomeAssistantRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HomeAssistantRecord> &
      Partial<Record<"token" | "refreshToken" | "clientId", unknown>> & { version?: number };
    const credential = credentialOf(parsed);
    if (
      parsed.version !== VERSION ||
      typeof parsed.address !== "string" ||
      !credential ||
      parseHomeAssistantAddress(parsed.address) !== parsed.address
    ) {
      return null;
    }
    return {
      address: parsed.address,
      credential,
      addedAt: typeof parsed.addedAt === "string" ? parsed.addedAt : "",
      addedBy: typeof parsed.addedBy === "string" ? parsed.addedBy : "",
      tvs: (Array.isArray(parsed.tvs) ? parsed.tvs : [])
        .filter((tv) => typeof tv?.id === "string" && TV_ID_PATTERN.test(tv.id) && typeof tv.name === "string")
        .map(({ id, name }) => ({ id, name })),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Not the error itself: a JSON error can quote the file, token included.
      onWarning("Could not read the Home Assistant settings");
    }
    return null;
  }
}

function credentialOf(parsed: { token?: unknown; refreshToken?: unknown; clientId?: unknown }): HomeAssistantCredential | null {
  const { token, refreshToken, clientId } = parsed;
  if (typeof refreshToken === "string" && refreshToken && typeof clientId === "string" && clientId) {
    return { refreshToken, clientId };
  }
  return typeof token === "string" && token ? { token } : null;
}

/**
 * `homeassistant.local:8123` and the like as an origin, or null. Without a
 * scheme it means http, which is what Home Assistant serves on a home network.
 */
export function parseHomeAssistantAddress(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 300 || /\s/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return null;
  if (url.username || url.password) return null;
  return url.origin;
}
