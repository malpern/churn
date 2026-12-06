import { execFile } from "node:child_process";
import { access, rename, unlink, writeFile } from "node:fs/promises";

import type { ProbeResult } from "./plan.js";
import type { RemuxDeps } from "./remux.js";

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
  /** Lowest CPU and I/O priority, so playback on the same box never stutters. */
  nice?: boolean;
}

const DEFAULT_TOOLS: FfmpegTools = { ffmpeg: "ffmpeg", ffprobe: "ffprobe", nice: true };
const MAX_OUTPUT = 64 * 1024 * 1024;

function run(command: string, args: string[], nice: boolean): Promise<string> {
  const [file, argv] = nice ? ["nice", ["-n", "19", command, ...args]] : [command, args];
  return new Promise((resolve, reject) => {
    execFile(file, argv, { maxBuffer: MAX_OUTPUT }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr).trim().split("\n").slice(-3).join(" ");
        reject(new Error(detail || error.message));
        return;
      }
      resolve(String(stdout));
    });
  });
}

export async function probeFile(file: string, tools: FfmpegTools = DEFAULT_TOOLS): Promise<ProbeResult> {
  const output = await run(
    tools.ffprobe,
    ["-v", "error", "-show_format", "-show_streams", "-show_chapters", "-of", "json", file],
    false,
  );
  return JSON.parse(output) as ProbeResult;
}

/** True when this ffmpeg can turn Dolby Vision profile 7 into plain HDR10. */
export async function canStripDolbyVision(tools: FfmpegTools = DEFAULT_TOOLS): Promise<boolean> {
  try {
    const output = await run(tools.ffmpeg, ["-hide_banner", "-bsfs"], false);
    return output.split(/\s+/).includes("dovi_rpu");
  } catch {
    return false;
  }
}

export function ffmpegRemuxDeps(tools: FfmpegTools = DEFAULT_TOOLS): RemuxDeps {
  return {
    runFfmpeg: async (args) => {
      await run(tools.ffmpeg, args, tools.nice !== false);
    },
    probe: (file) => probeFile(file, tools),
    exists: async (file) => {
      try {
        await access(file);
        return true;
      } catch {
        return false;
      }
    },
    writeFile: (file, contents) => writeFile(file, contents, { mode: 0o644 }),
    rename,
    unlink,
  };
}
