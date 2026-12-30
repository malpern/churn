import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

import { ApiError, UpstreamError } from "./errors.js";

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

// The playback service has no conditional stop or receipt lookup. A timeout
// can mean success, even when the visible playback position hasn't changed.
// Keep the claim until a definitive reply. Never steal it on a timer.
export async function completeOnce(
  stateDir: string,
  session: string,
  viewing: string,
  stop: object,
  deliver: () => Promise<void>,
): Promise<void> {
  const dir = path.join(stateDir, "playback-completions", digest(session));
  const file = path.join(dir, digest(viewing.toLowerCase()));
  const fingerprint = digest(JSON.stringify(stop));
  const uncertain = () => new ApiError(409, "viewing_uncertain", "Playback confirmation is unavailable.");
  await mkdir(dir, { recursive: true, mode: 0o700 });

  async function recorded(): Promise<boolean> {
    let value: string;
    try {
      value = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (value.slice(1) !== fingerprint) {
      throw new ApiError(409, "viewing_conflict", "This viewing has different playback data.");
    }
    if (value !== "1" + fingerprint) throw uncertain();
    return true;
  }

  if (await recorded()) return;
  if ((await readdir(dir)).length >= 32768) {
    throw new ApiError(507, "completion_limit", "Playback receipt storage is full.");
  }
  // A crash during preparation can leave only a private temporary file,
  // never an empty published claim. link() is exclusive across processes.
  const temp = path.join(dir, ".prepare-" + randomUUID());
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile("0" + fingerprint);
    await handle.sync();
    try {
      await link(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await recorded()) return;
      throw uncertain();
    }
    try {
      const directory = await open(dir, "r");
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (error) {
      await unlink(file);
      throw error;
    }
    try {
      await deliver();
    } catch (error) {
      if (error instanceof UpstreamError && (error.kind === "unauthorized" ||
          (error.status && error.status >= 400 && error.status < 500 && error.status !== 408))) {
        await unlink(file);
      }
      throw error;
    }
    const result = await handle.write("1", 0);
    if (result.bytesWritten !== 1) throw uncertain();
    await handle.sync();
  } finally {
    await handle.close();
    await unlink(temp);
  }
}
