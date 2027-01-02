import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * What the media worker is about to repackage, left where the dashboard can
 * read it. Until a file is repackaged Jellyfin can only send it in pieces, and
 * a copy saved from those can repeat its last seconds, so the apps wait.
 */
interface PendingMedia {
  /** When the pass that wrote this began. */
  passStartedAt: number;
  writtenAt: number;
  /** Soon to be repackaged, or too new to have been looked at. */
  files: string[];
  /** Everything else in the library: as good as it will get, or not ours to change now. */
  left: string[];
}

/** Longer than any one repackage. An older note means the worker is off or stuck. */
const STALE_AFTER_MS = 60 * 60_000;
/** Jellyfin may not have read a repackaged file again yet. */
const SETTLE_MS = 2 * 60_000;
const MAX_ASKED = 500;

const pendingFile = (stateDir: string) => path.join(stateDir, "media-pending.json");

export async function writePendingMedia(stateDir: string, pending: PendingMedia): Promise<void> {
  await mkdir(stateDir, { recursive: true });
  const file = pendingFile(stateDir);
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(pending)}\n`, { mode: 0o600 });
  await rename(temporary, file);
}

function readPendingMedia(stateDir: string): PendingMedia | undefined {
  try {
    const parsed = JSON.parse(readFileSync(pendingFile(stateDir), "utf8")) as Partial<PendingMedia>;
    return typeof parsed.passStartedAt === "number" &&
      typeof parsed.writtenAt === "number" &&
      Array.isArray(parsed.files) &&
      Array.isArray(parsed.left)
      ? (parsed as PendingMedia)
      : undefined;
  } catch {
    // No worker, or nothing written yet.
    return undefined;
  }
}

/**
 * Whether the worker will repackage a file soon. Ask only about one that
 * can't be sent as it is. Always answers no in the end: a worker that is off,
 * or has looked and left the file alone, holds nothing up.
 */
export function createPendingMediaLookup(stateDir: string, now: () => number = Date.now) {
  /** When each file was last known to be waiting, or first asked about. */
  const asked = new Map<string, number>();

  return (file: string): boolean => {
    const pending = readPendingMedia(stateDir);
    if (!pending || now() - pending.writtenAt > STALE_AFTER_MS) {
      return false;
    }
    if (pending.files.includes(file)) {
      remember(asked, file, now());
      return true;
    }
    const waited = asked.get(file);
    if (waited !== undefined && now() - waited < SETTLE_MS) {
      return true;
    }
    if (pending.left.includes(file)) {
      return false;
    }
    // Newer than the last pass: wait for one that began after this was asked.
    return pending.passStartedAt <= (waited ?? remember(asked, file, now()));
  };
}

function remember(asked: Map<string, number>, file: string, at: number): number {
  asked.delete(file);
  asked.set(file, at);
  const oldest = asked.keys().next().value;
  if (asked.size > MAX_ASKED && oldest !== undefined) {
    asked.delete(oldest);
  }
  return at;
}
