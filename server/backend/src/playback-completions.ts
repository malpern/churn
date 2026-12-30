import { createHash } from "node:crypto";
import { mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

import { ApiError, UpstreamError } from "./errors.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// The same viewing can be retried after a lost HTTP response or an app restart.
// The directory belongs to one authenticated session. No credentials, media
// identifiers or watch positions are written to it.
export async function completeOnce(
  stateDir: string,
  session: string,
  viewing: string,
  stop: object,
  deliver: () => Promise<void>,
  watchState: () => Promise<string>,
  now: () => number = Date.now,
): Promise<void> {
  const dir = path.join(stateDir, "playback-completions", digest(session));
  const base = path.join(dir, digest(viewing.toLowerCase()));
  const fingerprint = digest(JSON.stringify(stop));
  const superseded = () => new ApiError(409, "viewing_superseded", "Watch history changed during delivery.");
  const pending = () => new ApiError(409, "viewing_pending", "This completion is not confirmed yet.");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  let file = base;
  let original: string | undefined;
  // Each attempt has its own exclusive claim. Never replace a claim while
  // another request might still be delivering it.
  for (let attempt = 0; ; attempt++) {
    file = base + "." + attempt;
    let record: string;
    try {
      record = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    const [signature, previous, timestamp] = record.slice(1).split(":");
    if (!signature || !previous || !timestamp) throw pending();
    if (signature !== fingerprint) {
      throw new ApiError(409, "viewing_conflict", "This viewing has different playback data.");
    }
    if (record.startsWith("1")) return;
    if (record.startsWith("2")) throw superseded();
    if (!record.startsWith("0") || !(now() - Number(timestamp) >= 300_000)) throw pending();
    original = previous;
  }
  // Bound each session without expiring a receipt that could still be retried.
  if ((await readdir(dir)).length >= 32768) {
    throw new ApiError(507, "completion_limit", "Playback receipt storage is full.");
  }
  const before = digest(await watchState());
  // If another viewing changed progress, retire this operation without
  // confirming it. The device must keep the file and prefer the server position.
  const changed = original !== undefined && before !== original;
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw pending();
    throw error;
  }

  try {
    // Claim the operation before contacting Jellyfin. Concurrent calls can
    // never both submit it. Only the single confirmed byte permits success.
    try {
      await handle.writeFile([(changed ? "2" : "0") + fingerprint, before, now()].join(":"));
      await handle.sync();
      const directory = await open(dir, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
      await unlink(file);
      throw error;
    }
    if (changed) throw superseded();
    try {
      await deliver();
    } catch (error) {
      // Never replay an ambiguous upstream timeout over more recent progress.
      if (error instanceof UpstreamError && (error.kind === "unauthorized" ||
          (error.status && error.status >= 400 && error.status < 500 && error.status !== 408))) {
        await unlink(file);
      }
      throw error;
    }
    const result = await handle.write("1", 0);
    if (result.bytesWritten !== 1) throw new Error("Could not confirm playback");
    await handle.sync();
  } finally {
    await handle.close();
  }
}
