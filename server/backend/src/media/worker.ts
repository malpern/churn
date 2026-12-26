import path from "node:path";

import { planMedia, type MediaPlan, type MediaVerdict, type ProbeResult } from "./plan.js";
import { isSeedingFrom, type RemuxResult } from "./remux.js";

/**
 * One pass over the library: find files that would play with conversion on
 * Apple devices and repackage them as MP4, one at a time.
 *
 * A file is left alone while a torrent is still reading from it, while it is
 * playing, or while it is still new (it may be mid-import). Every decision is
 * recorded, so a pass only probes files that are new or have changed.
 */

export interface LibraryFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export type MediaStatus =
  | MediaVerdict
  /** Repackaged by churn into the MP4 at `output`. */
  | "converted"
  /** Repackaging failed; `problems` says why. Retried later. */
  | "failed";

/**
 * Bump when the planner starts finding something new, so files recorded by an
 * older planner are looked at again (once).
 */
export const PLAN_VERSION = 3;

export interface MediaRecord {
  /** `size:mtimeMs` when recorded; a change means the file is new again. */
  signature: string;
  /** The planner that recorded it; older ones are looked at again. */
  planVersion?: number;
  status: MediaStatus;
  reasons: string[];
  checkedAt: string;
  output?: string;
  failures?: number;
}

export interface MediaState {
  files: Record<string, MediaRecord>;
}

export interface MediaWorkerDeps {
  listLibraryFiles(): Promise<LibraryFile[]>;
  /** `content_path` of every torrent qBittorrent knows about. */
  seedingPaths(): Promise<string[]>;
  /** Files Jellyfin is playing now. */
  playingPaths(): Promise<string[]>;
  probe(file: string): Promise<ProbeResult>;
  remux(file: string, plan: MediaPlan): Promise<RemuxResult>;
  /** Tell Sonarr/Radarr and Jellyfin that `before` became `after`. */
  announce(before: string, after: string): Promise<void>;
  now(): number;
  log(message: string): void;
}

export interface MediaWorkerOptions {
  canStripDolbyVision?: boolean;
  /** Files changed more recently than this are left for the next pass. */
  minAgeMs?: number;
  /** Repackages per pass. */
  maxRemuxes?: number;
  /** Wait this long before retrying a failed repackage. */
  retryAfterMs?: number;
  /** Give up on a file after this many failed repackages. */
  maxFailures?: number;
}

export const DEFAULT_MIN_AGE_MS = 10 * 60_000;
export const DEFAULT_RETRY_AFTER_MS = 24 * 60 * 60_000;
export const DEFAULT_MAX_FAILURES = 3;

export interface MediaPassResult {
  state: MediaState;
  converted: string[];
  waiting: { seeding: number; playing: number; recent: number };
}

export async function runMediaPass(
  previous: MediaState,
  deps: MediaWorkerDeps,
  options: MediaWorkerOptions = {},
): Promise<MediaPassResult> {
  const minAgeMs = options.minAgeMs ?? DEFAULT_MIN_AGE_MS;
  const maxRemuxes = options.maxRemuxes ?? 1;
  const retryAfterMs = options.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;
  const maxFailures = options.maxFailures ?? DEFAULT_MAX_FAILURES;
  const now = deps.now();
  const files: Record<string, MediaRecord> = {};
  const converted: string[] = [];
  const waiting = { seeding: 0, playing: 0, recent: 0 };

  const library = await deps.listLibraryFiles();
  const [seeding, playing] = await Promise.all([deps.seedingPaths(), deps.playingPaths()]);
  const playingSet = new Set(playing.map((file) => path.normalize(file)));

  for (const file of library) {
    const signature = `${file.size}:${Math.trunc(file.mtimeMs)}`;
    const known = previous.files[file.path];
    if (
      known &&
      known.signature === signature &&
      known.planVersion === PLAN_VERSION &&
      !needsAnotherLook(known, now, retryAfterMs, maxFailures)
    ) {
      files[file.path] = known;
      continue;
    }
    if (isSeedingFrom(file.path, seeding)) {
      waiting.seeding += 1;
      continue;
    }
    if (playingSet.has(path.normalize(file.path))) {
      waiting.playing += 1;
      continue;
    }
    if (now - file.mtimeMs < minAgeMs) {
      waiting.recent += 1;
      continue;
    }

    let plan: MediaPlan;
    try {
      plan = planMedia(await deps.probe(file.path), path.basename(file.path), {
        canStripDolbyVision: options.canStripDolbyVision === true,
      });
    } catch (error) {
      deps.log(`media: could not read ${file.path}: ${errorText(error)}`);
      continue;
    }
    const record = (status: MediaStatus, extra: Partial<MediaRecord> = {}): MediaRecord => ({
      signature,
      planVersion: PLAN_VERSION,
      status,
      reasons: plan.reasons,
      checkedAt: new Date(now).toISOString(),
      ...extra,
    });

    if (plan.verdict !== "remux") {
      files[file.path] = record(plan.verdict);
      if (plan.verdict === "swap" || plan.verdict === "hold") {
        deps.log(`media: ${plan.verdict} ${file.path}: ${plan.reasons.join("; ")}`);
      }
      continue;
    }
    if (converted.length >= maxRemuxes) {
      // Leave unrecorded so the next pass picks it up.
      continue;
    }

    deps.log(`media: repackaging ${file.path} (${plan.reasons.join("; ")})`);
    const result = await deps.remux(file.path, plan);
    if (!result.ok) {
      const failures = (known?.status === "failed" ? (known.failures ?? 0) : 0) + 1;
      files[file.path] = { ...record("failed", { failures }), reasons: result.problems };
      deps.log(`media: failed ${file.path}: ${result.problems.join("; ")}`);
      continue;
    }
    converted.push(result.output);
    for (const warning of result.warnings) {
      deps.log(`media: ${result.output}: ${warning}`);
    }
    if (result.output !== file.path) {
      files[result.output] = {
        ...record("converted", { output: result.output }),
        // The MP4's own signature is unknown here; the next pass records it
        // as "direct" after probing it once.
        signature: "",
      };
    }
    try {
      await deps.announce(file.path, result.output);
    } catch (error) {
      deps.log(`media: repackaged ${file.path}, but could not tell the library: ${errorText(error)}`);
    }
  }

  return { state: { files }, converted, waiting };
}

function needsAnotherLook(
  record: MediaRecord,
  now: number,
  retryAfterMs: number,
  maxFailures: number,
): boolean {
  if (record.status !== "failed") {
    return false;
  }
  if ((record.failures ?? 0) >= maxFailures) {
    return false;
  }
  return now - Date.parse(record.checkedAt) >= retryAfterMs;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
