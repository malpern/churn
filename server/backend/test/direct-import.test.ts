import {createHash} from "node:crypto";
import {existsSync,mkdirSync,writeFileSync,unlinkSync} from "node:fs";
import { UpstreamError } from "../src/errors.js";
import { importState } from "./import-state.js";
import { mediaOwnerTag, grabTorrentDirect, withGrants, approved, legacyOutstanding, migrateLegacyImports as migrate, recoverPendingImport as recoverPending, withImportStatus, finishedDirectDownloadMessage as message } from "../src/direct-grab.js";
import { describe, expect, it } from "vitest";

import type { AppConfig } from "../src/config.js";
import {
  createDirectImporter,
  completedNames,
  importLanded,
  importableFiles,
  type DirectImportFile,
  type DirectImportFileIds,
  type DirectImporterDeps,
} from "../src/direct-import.js";
import type { QbittorrentTorrent as Torrent } from "../src/upstream/qbittorrent.js";
import type { ServarrCommand, ServarrManualImportItem } from "../src/upstream/servarr.js";

const HASH = "a".repeat(40);
const FAILED = "churn-import-failed";
const SENT = "churn-imported";
const SERIES = "churn-series-3";
const selection=()=>({hash:HASH,media:SERIES,owner:"-",coverage:"-"});
const IMPORTED = "downloadFolderImported";
const firstImport = async () => [{downloadId:HASH,seriesId:3,episodeId:12,eventType:IMPORTED,date:new Date(0).toISOString()}];


function config(): AppConfig {
  return {
    stateDir: importState(), requestTimeoutMs: 500,
    services: {
      jellyfin: { id: "jellyfin", name: "Jellyfin", url: "http://jellyfin.test", apiKey: "j" },
      sonarr: { id: "sonarr", name: "Sonarr", url: "http://sonarr.test", apiKey: "s" },
      radarr: { id: "radarr", name: "Radarr", url: "http://radarr.test", apiKey: "r" },
    },
    qbittorrent: { url: "http://qbittorrent.test", apiKey: "q" },
  } as unknown as AppConfig;
}

function torrent(overrides: Partial<Torrent> = {}): Torrent {
  return {
    hash: HASH,
    category: overrides.tags?.includes("churn-movie-") ? "churn-movies" : "churn-tv",
    state: "uploading",
    name: "Show.S01E02.1080p",
    progress: 1,
    save_path: "/data/churn-tv",
    content_path: "/data/churn-tv/Show.S01E02.1080p.mkv",
    tags: "churn-direct,churn-import,churn-series-3",
    ...overrides,
  };
}

function adding(row:Torrent,tags:string[]) {
	return {...row,tags:row.tags+","+tags.join(",")};
}
function removing(row:Torrent,tags:string[]) {
	return {...row,tags:row.tags!.split(",").filter(t=>!tags.includes(t)).join(",")};
}

const episodeItem: ServarrManualImportItem = {
  path: "/data/churn-tv/Show.S01E02.1080p.mkv",
  series: { id: 3 },
  episodes: [{ id: 12 }],
  quality: { quality: { id: 9 } },
  languages: [{ id: 1 }],
  releaseGroup: "GRP",
  rejections: [],
};

/** A fake arr and qBittorrent that records what the importer asks of them. */
function fakes(overrides: Partial<DirectImporterDeps> = {}) {
  const calls: string[] = [];
  const started: DirectImportFile[][] = [];
  let fileId: number | undefined;
  let status = "queued";
  const deps: DirectImporterDeps = {
    root:async()=>"/data",
    history:async () => fileId && started.length ? firstImport() : [],
    commands:async () => [],
    fileNames: async () => ["Show.S01E02.1080p.mkv"],
    preview: async (service, input) => {
      calls.push(`preview ${service} ${input.folder} ${input.seriesId ?? input.movieId}`);
      return [episodeItem];
    },
    start: async (service, files) => {
      calls.push(`start ${service}`);
      started.push(files);
      return { id: 77, status: "queued" };
    },
    command: async (_service, id): Promise<ServarrCommand> => {
      calls.push(`command ${id}`);
      return { id, queued:new Date(0).toISOString(), name:"ManualImport",body:{files:started.at(-1)}, status };
    },
    fileIds: async (target): Promise<DirectImportFileIds> =>
      new Map((target.service === "radarr" ? [target.arrId] : target.episodeIds).map((id) => [id, fileId])),
    addTags: async (hash, tags) => {
      calls.push(`add ${hash.slice(0, 4)} ${tags.join(",")}`);
    },
    removeTags: async (hash, tags) => {
      calls.push(`remove ${hash.slice(0, 4)} ${tags.join(",")}`);
    },
    ...overrides,
  };
  return {
    deps,
    calls,
    started,
    expectStarts(n:number) { expect(started).toHaveLength(n); },
    finish(newFileId: number | undefined, newStatus = "completed") {
      fileId = newFileId;
      status = newStatus;
    },
  };
}

function restart(cfg:AppConfig,fake:ReturnType<typeof fakes>,now:()=>number=()=>0,retryMs?:number) {
	return createDirectImporter(cfg,{deps:fake.deps,now,retryMs});
}

function importer(deps: DirectImporterDeps, clock: { t: number }, log: string[] = []) {
	let queue: Torrent[] = [];
	const run = createDirectImporter(config(), {
		deps: {queue:async () => queue, ...deps,
			removeTags: async (hash, tags) => {
				await deps.removeTags(hash, tags);
				for (const row of queue) if (row.hash === hash) row.tags = row.tags!.split(",").filter(t => !tags.includes(t)).join(",");
			},
			addTags: async (hash, tags) => {
				await deps.addTags(hash, tags);
				for (const row of queue) if (row.hash === hash) row.tags += "," + tags.join(",");
			},
		},
    now: () => clock.t,
    retryMs: 1_000,
    timeoutMs: 60_000,
    log: (message) => log.push(message),
  });
	return {poll: async (rows: Torrent[]) => {
		queue = rows.map(r => ({...r}));
		await run.poll(rows);
	}};
}

describe("importableFiles", () => {
  it("keeps the files the arr matched to the grabbed title, without samples", () => {
    const files = importableFiles(
      [
        episodeItem,
        { ...episodeItem, path: "/x/sample.mkv", rejections: [{ reason: "Sample" }] },
        { ...episodeItem, path: "/x/other.mkv", series: { id: 4 } },
        { ...episodeItem, path: "/x/unparsed.mkv", episodes: [] },
        // The user picked this release, so an arr preference does not stop it.
        { ...episodeItem, path: "/x/lower.mkv", rejections: [{ reason: "Not an upgrade" }] },
      ],
      "series",
      3,
    );
    expect(files).toEqual([
      {
        path: "/data/churn-tv/Show.S01E02.1080p.mkv",
        seriesId: 3,
        episodeIds: [12],
        quality: { quality: { id: 9 } },
        languages: [{ id: 1 }],
        releaseGroup: "GRP",
      },
      expect.objectContaining({ path: "/x/lower.mkv" }),
    ]);
  });

  it("passes the arr's release details back unchanged", () => {
    const [file] = importableFiles(
      [{ ...episodeItem, indexerFlags: 8, releaseType: "singleEpisode" }],
      "series",
      3,
    );
    expect(file).toMatchObject({ indexerFlags: 8, releaseType: "singleEpisode" });
  });

  it("matches movies by id", () => {
    expect(
      importableFiles(
        [
          { path: "/data/churn-movies/Dune.mkv", movie: { id: 7 } },
          { path: "/data/churn-movies/Other.mkv", movie: { id: 8 } },
        ],
        "movie",
        7,
      ),
    ).toEqual([{ path: "/data/churn-movies/Dune.mkv", movieId: 7 }]);
  });
});

describe("importLanded", () => {
  it("needs a new file for every target", () => {
    expect(importLanded(new Map([[1, undefined]]), new Map([[1, 5]]))).toBe(true);
    expect(importLanded(new Map([[1, 4]]), new Map([[1, 5]]))).toBe(true);
    expect(importLanded(new Map([[1, 5]]), new Map([[1, 5]]))).toBe(false);
    expect(importLanded(new Map(), new Map([[1, undefined]]))).toBe(false);
    expect(importLanded(new Map(), new Map())).toBe(false);
  });
});

describe("createDirectImporter", () => {
  it("tags, imports by copy and follows the import into the library", async () => {
    const fake = fakes();
    const clock = { t: 0 };
    const log: string[] = [];
    const run = importer(fake.deps, clock, log);

    await run.poll([torrent()]);
    expect(fake.calls).toEqual([
      `preview sonarr /data/churn-tv/Show.S01E02.1080p.mkv undefined`,
      // Tagged before the import is sent, so a restart cannot send it twice.
      "add aaaa churn-imported",
      "start sonarr",
    ]);
    expect(fake.started[0]).toEqual([expect.objectContaining({ seriesId: 3, episodeIds: [12] })]);

    const tagged = torrent({ tags: "churn-direct,churn-import,churn-imported,churn-series-3" });
    await run.poll([tagged]);
    expect(fake.calls.at(-1)).toBe("command 77");

    fake.finish(501);
    fake.calls.length = 0;
    await run.poll([tagged]);
    await run.poll([tagged]);
    // Done: one status check, then nothing more for this torrent.
    expect(fake.calls).toEqual(["command 77"]);
    expect(log.at(-1)).toContain("is in the library");
  });

  it("leaves alone downloads that are unfinished, older, imported or given up", async () => {
    const fake = fakes();
    const run = importer(fake.deps, { t: 0 });
    await run.poll([
      torrent({ progress: 0.5 }),
      torrent({ tags: "churn-direct,churn-series-3" }),
      torrent({ tags: "churn-direct,churn-import,churn-imported,churn-series-3" }),
      torrent({ tags: "churn-direct,churn-import,churn-import-failed,churn-series-3" }),
      torrent({ tags: "churn-import,churn-series-3" }),
    ]);
    expect(fake.calls).toEqual([]);
  });

  it("retries after a wait and gives up after three attempts", async () => {
    const fake = fakes({
      preview: async () => {
        fake.calls.push("preview");
        return [{ path: episodeItem.path, rejections: [{ reason: "Unknown Series" }] }];
      },
    });
    const clock = { t: 0 };
    const log: string[] = [];
    const run = importer(fake.deps, clock, log);

    await run.poll([torrent()]);
    await run.poll([torrent()]);
    expect(fake.calls).toEqual(["preview"]);
    expect(log.at(-1)).toContain("Unknown Series");

    clock.t = 1_000;
    await run.poll([torrent()]);
    clock.t = 2_000;
    await run.poll([torrent()]);
    expect(fake.calls).toEqual(["preview", "preview", "preview", "add aaaa churn-import-failed"]);
    expect(log.at(-1)).toContain("giving up");
  });

  it("removes the imported tag when the arr refuses the import", async () => {
    const fake = fakes({
      start: async () => {
        throw new UpstreamError("sonarr","http","400 bad request",400);
      },
    });
    const run = importer(fake.deps, { t: 0 });
    await run.poll([torrent()]);
    expect(fake.calls.slice(-2)).toEqual(["add aaaa churn-imported", "remove aaaa churn-imported"]);
  });

  it("retries when the arr reports the import failed", async () => {
    const fake = fakes();
    const clock = { t: 0 };
    const run = importer(fake.deps, clock);
    const tagged = torrent({ tags: "churn-direct,churn-import,churn-imported,churn-series-3" });

    await run.poll([torrent()]);
    fake.finish(undefined, "failed");
    await run.poll([tagged]);
    expect(fake.calls.slice(-2)).toEqual(["command 77", "remove aaaa churn-imported"]);

    clock.t = 1_000;
    fake.calls.length = 0;
    await run.poll([torrent()]);
    expect(fake.calls).toContain("start sonarr");
  });

  it("does not trust a completed import that left the old file in place", async () => {
    const fake = fakes({history:async()=>[],fileIds:async()=>new Map([[12,400]])});
    const log: string[] = [];
    const run = importer(fake.deps, { t: 0 }, log);
    const tagged = torrent({ tags: "churn-direct,churn-import,churn-imported,churn-series-3" });

    await run.poll([torrent()]);
    fake.finish(400);
    await run.poll([tagged]);
    expect(fake.calls.at(-1)).toBe("remove aaaa churn-imported");
    expect(log.at(-1)).toContain("finished without importing it");
  });

  it("does not resubmit a command that is still pending", async () => {
    const fake = fakes();
    const clock = { t: 0 };
    const log: string[] = [];
    const run = importer(fake.deps, clock, log);
    const tagged = torrent({ tags: "churn-direct,churn-import,churn-imported,churn-series-3" });

    await run.poll([torrent()]);
    clock.t = 60_000;
    await run.poll([tagged]);
    expect(fake.calls.at(-1)).toBe("add aaaa churn-import-failed");
    expect(log.at(-1)).toContain("status uncertain");
  });

  it("ignores sibling downloads when previewing a single video", async () => {
    const fake = fakes({
      preview: async (_, input) => {
        if (input.folder === episodeItem.path) return [];
        expect(input).toEqual({ folder: "/data/churn-tv" });
        return [episodeItem, { ...episodeItem, path: "/data/churn-tv/Show.S01E03.mkv" }];
      },
    });
    await importer(fake.deps, { t: 0 }).poll([torrent()]);
    expect(fake.started).toEqual([[expect.objectContaining({ path: episodeItem.path })]]);
  });

  it("starts at most two imports per poll", async () => {
    const fake = fakes(separateEpisodes());
    const run = importer(fake.deps, { t: 0 });
    await run.poll(
      ["b", "c", "d"].map((c) => torrent({ hash: c.repeat(40) })),
    );
    expect(fake.calls.filter((call) => call.startsWith("start"))).toHaveLength(2);
  });

  it("imports movies through Radarr", async () => {
    const fake = fakes({
      fileNames: async () => ["Dune/Dune.mkv"],
      preview: async (service, input) => {
        fake.calls.push(`preview ${service} ${input.movieId}`);
        return [{ path: "/data/churn-movies/Dune/Dune.mkv", movie: { id: 7 } }];
      },
    });
    const run = importer(fake.deps, { t: 0 });
    await run.poll([
      torrent({
        save_path: "/data/churn-movies",
        content_path: "/data/churn-movies/Dune",
        tags: "churn-direct,churn-import,churn-movie-7",
      }),
    ]);
    expect(fake.calls).toEqual(["preview radarr undefined", "add aaaa churn-imported", "start radarr"]);
    expect(fake.started[0]).toEqual([{ path: "/data/churn-movies/Dune/Dune.mkv", movieId: 7, downloadId:HASH }]);
  });
});

it("imports the downloaded episode instead of refreshing the two old library files", async () => {
  const fake = fakes({
    preview: async (_, input) => input.seriesId ? [2, 4].map(id => ({
      ...episodeItem, path: "/data/media/tv/Show/Season 29/Show.S29E0" + id + ".mp4", episodes: [{ id }],
    })) : [episodeItem],
  });
  await importer(fake.deps, { t: 0 }).poll([torrent()]);
  expect(fake.started).toEqual([[expect.objectContaining({ path: episodeItem.path, episodeIds: [12] })]]);
});

it("keeps only files inside the selected pack even when the title matches", async () => {
  const folder = "/data/churn-tv/Show";
  const fake = fakes({
    fileNames: async () => ["Show/Show.mkv"],
    preview: async () => ["/Show.mkv", "/stale.mkv", "2/Other.mkv", "/../Other.mkv"].map(suffix => ({
      ...episodeItem, path: folder + suffix,
    })),
  });
  await importer(fake.deps, { t: 0 }).poll([torrent({ content_path: folder })]);
  expect(fake.started).toEqual([[expect.objectContaining({ path: folder + "/Show.mkv" })]]);
});

it.each(["/data/churn-tv/child/..", "/data/elsewhere/Show"])(
  "never previews a shared or unrelated download path %s", async content_path => {
    const fake = fakes();
    await importer(fake.deps, { t: 0 }).poll([torrent({ content_path, save_path: "/data/churn-tv" })]);
    expect(fake.calls.some(call => call.startsWith("preview"))).toBe(false);
  },
);

it.each([undefined, "", "   ", "relative"])("refuses an unusable save path %s", async save_path => {
  const fake = fakes();
  await importer(fake.deps, { t: 0 }).poll([torrent({ save_path })]);
  expect(fake.started).toEqual([]);
});

it("allows a pack directory named like a video", async () => {
  const folder = "/data/churn-tv/Pack.mkv";
  const fake = fakes({ fileNames: async () => ["Pack.mkv/ep.mkv"], preview: async (_, input) => input.folder === folder ?
    [{...episodeItem, path: folder + "/ep.mkv"}] : [] });
  await importer(fake.deps, { t: 0 }).poll([torrent({ content_path: folder })]);
  expect(fake.started).toHaveLength(1);
});

it("accepts only completed selected members in a shared pack folder", async () => {
  const fake = fakes({
    fileNames: async () => ["a.mkv", "b.mkv"],
    preview: async () => ["a", "b", "c"].map(n => ({ ...episodeItem, path: "/data/churn-tv/" + n + ".mkv" })),
  });
  await importer(fake.deps, { t: 0 }).poll([torrent({ content_path: "/data/churn-tv" })]);
  expect(fake.started[0]?.map(f => f.path)).toEqual(["/data/churn-tv/a.mkv", "/data/churn-tv/b.mkv"]);
});

it("never asks for a preview of filesystem root", async () => {
  const fake = fakes();
  await importer(fake.deps, { t: 0 }).poll([torrent({ save_path: "/", content_path: "/Show.S01E02.1080p.mkv" })]);
  expect(fake.calls.some(call => call.startsWith("preview"))).toBe(false);
});

it("excludes skipped, incomplete and unverified torrent members", () => {
  expect(completedNames([{ name: "done", priority: 1, progress: 1 }, { name: "skip", priority: 0, progress: 1 },
    { name: "partial", priority: 1, progress: 0.5 }, { name: "unknown", priority: 1 }, { name: "unselected", progress: 1 }])).toEqual(["done"]);
});

it("keeps the sole selected member of a rootless pack", async () => {
  const fake = fakes();
  await importer(fake.deps, { t: 0 }).poll([torrent({ content_path: "/data/churn-tv" })]);
  expect(fake.started).toEqual([[expect.objectContaining({path: episodeItem.path})]]);
});

it("does not collapse a sibling with trailing filename space into a selected file", async () => {
  const fake = fakes({ preview: async () => [{ ...episodeItem, path: episodeItem.path + " " }, episodeItem] });
  await importer(fake.deps, { t: 0 }).poll([torrent()]);
  expect(fake.started).toEqual([[expect.objectContaining({ path: episodeItem.path })]]);
});

const failureCall="add aaaa "+FAILED, undoCall="remove aaaa "+SENT;
const V2="e".repeat(64);
const TV="churn-tv";
function oneRow(read:()=>Torrent,write:(r:Torrent)=>void):Partial<DirectImporterDeps>{
	return {
		queue:async()=>[read()],
		addTags:async(_,tags)=>write(adding(read(),tags)),
		removeTags:async(_,tags)=>write(removing(read(),tags))
	};
}
const OTHER="churn-series-9";
const VIDEO="Show.S01E02.1080p.mkv";
const FIRST="/data/churn-tv/Pack/a.mkv";
const SECOND="/data/churn-tv/Pack/b.mkv";
const VERIFIED="churn-verified-v1";
const PENDING="churn-unverified";
const DIRECT="churn-direct";
it.each(["ok","rootless","twin","removed","lostRollback"])("checks direct designation and ticket holders at dispatch %s", async mode => {
	const stateDir = importState();
	const ticket = "churn-request-test";
	let tags = [DIRECT, SERIES, ticket, PENDING];
	const row = () => torrent({...(mode === "rootless" ? {content_path:"/data/churn-tv"} : {}),tags:tags.join(","), category:TV, state:"uploading"});
	const client = {
		getTorrents: async () => {
			if (mode === "lostRollback" && tags.includes(VERIFIED)) throw new Error("lost read");
			return [row()];
		},
		addTags: async (_: string[], added: string[]) => { tags.push(...added); },
		removeTags: async (_: string[], removed: string[]) => { if (mode === "lostRollback" && removed.includes(VERIFIED)) throw new Error("lost rollback"); tags = tags.filter(t => !removed.includes(t)); },
	};
	const recover = recoverPending(client, selection(), stateDir);
	if (mode === "lostRollback") await expect(recover).rejects.toThrow();
	else await recover;
	const fake = fakes({
		queue: async () => mode === "removed" ? [{...row(), tags:tags.slice(1).join(",")}] : mode === "twin" ? [row(), torrent({hash:"d".repeat(40), tags:ticket})] : [row()],
		addTags: async (id, added) => client.addTags([id], added),
		removeTags: async (id, removed) => client.removeTags([id], removed),
	});
	await createDirectImporter({...config(), stateDir}, { deps:fake.deps, now:() => 0 }).poll([row()]);
	if (mode === "twin") {
		const status = withImportStatus(await fake.deps.queue!(),stateDir);
		expect(message(status[0]!,"Sonarr")).toContain("not verified");
	}
	fake.expectStarts(["ok","rootless"].includes(mode) ? 1 : 0);
	expect(tags.includes(SENT)).toBe(["ok","rootless"].includes(mode));
});

it("rejects staged replacements", async () => {
	const fake = fakes({queue:async () => [torrent({tags:"churn-direct,churn-unverified,churn-series-3,churn-imported"})]});
	await importer(fake.deps, {t:0}).poll([torrent()]);
	fake.expectStarts(0);
});

it.each(["missingFiles", "error", "replaced"])("never changes a replacement or unhealthy transfer %s", async mode => {
	const fake = fakes({queue:async () => [torrent({
		state:mode === "replaced" ? "uploading" : mode,
		tags:"churn-direct,churn-import,churn-imported," + (mode === "replaced" ? "churn-movie-7" : SERIES)
	})]});
	await importer(fake.deps, {t:0}).poll([torrent()]);
	fake.expectStarts(0);
	expect(fake.calls.some(call => /^(add|remove) /.test(call))).toBe(false);
});

it.each(["preview", "command"])("retries safely after a queue outage at %s and restart", async mode => {
	const cfg = {...config(), stateDir:importState()};
	let row = torrent(), outage = false, firstRun = true;
	const fake = fakes({
		queue: async () => outage ? [] : [row],
		addTags: async (_, tags) => {
			row = adding(row,tags);
			if (firstRun && mode === "preview") outage = true;
		},
		removeTags: async (_, tags) => {
			row = removing(row,tags);
		}
	});
	let clock = 0;
	const make = () => restart(cfg,fake,()=>clock);
	const first = make();
	await first.poll([row]);
	if (mode === "command") {
		fake.finish(undefined,"failed");
		outage = true;
		await first.poll([row]);
	}
	expect(row.tags).toContain(SENT);
	outage = false;
	const second = make();
	await second.poll([row]);
	expect(row.tags).not.toContain(SENT);
	firstRun = false;
	clock += 180000;
	await second.poll([row]);
	fake.expectStarts(mode === "command" ? 2 : 1);
});

it("spares replacements on final failure", async () => {
	let current = torrent(), t = 0;
	const fake = fakes({queue:async () => [current], preview:async () => {
		if (t === 2000) current = torrent({tags:"churn-direct,churn-import,churn-movie-7"});
		return [];
	}});
	const run = createDirectImporter({...config(),stateDir:importState()}, {deps:fake.deps,now:()=>t,retryMs:1000});
	for (; t <= 2000; t += 1000) await run.poll([torrent()]);
	expect(fake.calls.some(call => call.includes(FAILED))).toBe(false);
});

it.each(["lost", "overlap", "alias"])("protects dispatch across %s", async mode => {
	const cfg = config();
	let row = torrent({infohash_v2:"b".repeat(64)}), sends = 0, removed = 0, pause = true;
	const fake = fakes({
		queue: async () => {
			if (pause && row.tags?.includes(SENT)) {
				pause = false;
				if (mode === "alias") return [];
				if (mode === "overlap") await run.poll([row]);
			}
			return [row];
		},
		addTags: async (_, tags) => { row = adding(row,tags); },
		removeTags: async (_, tags) => {
			removed++;
			row = removing(row,tags);
		},
		start:async () => { sends++; if (mode === "lost") throw new Error("response lost"); return {id:77}; }
	});
	const make = () => restart(cfg,fake);
	const run = make();
	await run.poll([row]);
	if (mode === "alias") row = {...row,infohash_v2:"c".repeat(64)};
	await make().poll([row]);
	expect(removed).toBe(0);
	expect(sends).toBe(mode === "alias" ? 0 : 1);
});

it.each([0,401,403])("rolls back explicit authentication failure %s", async code => {
	const fake = fakes({start:async () => { throw new UpstreamError("sonarr",code ? "http":"unauthorized","refused",code); }});
	const clock={t:0},run=importer(fake.deps,clock);
	await run.poll([torrent()]);
	expect(fake.calls.at(-1)).toBe("remove aaaa churn-imported");
	fake.finish(77);
	clock.t=60000;
	await run.poll([torrent()]);
	expect(fake.calls.filter(c=>c==="add aaaa "+SENT)).toHaveLength(1);
});

it("flags missing commands", async () => {
	let queries = 0;
	const fake = fakes({command:async () => { queries++; throw new Error("gone"); }});
	const clock = {t:0}, run = importer(fake.deps,clock);
	await run.poll([torrent()]);
	const marked = adding(torrent(),[SENT]);
	clock.t = 61000;
	await run.poll([marked]);
	await run.poll([marked]);
	expect(queries).toBe(1);
	expect(fake.calls).toContain("add aaaa churn-import-failed");
	fake.expectStarts(1);
});

it.each([false,true])("checks file IDs after a lost dispatch response, imported %s", async landed => {
	let reads = 0, dispatched=false;
	const fake = fakes({
		history:firstImport,

		start:async () => { dispatched=true; throw new Error("lost response"); },
		fileIds:async () => { reads++; return new Map([[12, dispatched && landed ? 123 : undefined]]); }
	});
	const run = importer(fake.deps,{t:0});
	await run.poll([torrent()]);
	expect(reads).toBe(landed?4:3);
	expect(fake.calls.includes("add aaaa churn-import-failed")).toBe(!landed);
	expect(fake.calls.includes("remove aaaa churn-imported")).toBe(false);
});

it("bounds marker write failures", async () => {
	const tags: string[] = [];
	const fake = fakes({queue:async () => [torrent()],addTags:async (_, values) => { tags.push(...values); }});
	const clock = {t:0}, run = importer(fake.deps,clock);
	for (;clock.t<5000;clock.t+=1000) await run.poll([torrent()]);
	expect(tags.slice(0,4)).toEqual([SENT,SENT,SENT,FAILED]);
	fake.expectStarts(0);
});

it("tracks hybrid aliases",async () => {
	const fake = fakes();
	const run = importer(fake.deps,{t:0});
	await run.poll([torrent({infohash_v1:HASH})]);
	fake.finish(undefined,"failed");
	await run.poll([torrent({infohash_v1:HASH,infohash_v2:V2,tags:"churn-direct,churn-import,churn-series-3,churn-imported"})]);
	expect(fake.calls).toContain("command 77");
	expect(fake.calls.at(-1)).toBe(undoCall);
});

function separateEpisodes() {
	let id=0;
	return {
		preview:async()=>[{...episodeItem,episodes:[{id:++id}]}],
		fileIds:async({episodeIds:[episode]}:{episodeIds:number[]})=>new Map([[episode!,undefined]])
	};
}
it("budgets uncertain checks separately",async()=>{
	const cfg=config();
	const all=Array.from("abcdef12",c=>torrent({hash:c.repeat(40)}));
	migrate(cfg.stateDir,all);
	const rows=all.slice(0,2);
	let sends=0,reads=0,t=0;
	const fake=fakes({
		queue:async()=>rows,
		addTags:async(hash,tags)=>{
			const i=rows.findIndex(r=>r.hash===hash);
			rows[i]=adding(rows[i]!,tags);
		},
		...separateEpisodes(),
		start:async()=>{sends++;throw Error("lost");}
	});
	const poll=()=>restart(cfg,fake,()=>t).poll(rows);
	await poll();
	await poll();
	t+=60000;
	rows.push(...all.slice(2,4));
	await poll();
	t+=60000;
	rows.push(...all.slice(4,6));
	await poll();
	t+=60000;
	rows.push(...all.slice(6));
	fake.deps.fileIds=async t=>{reads++;return new Map([[t.episodeIds[0]!,77]])};
	const checked:string[]=[];
	fake.deps.history=async(_,since)=>{checked.push(since);return []};
	await poll();
	expect(checked).toContain(new Date(0).toISOString());
	expect(sends).toBe(8);
	t+=60000;
	reads=0;
	await poll();
	expect(reads).toBe(2);
});

it("retries status without redispatch", async () => {
	const cfg = config();
	let row = torrent(), sends = 0, outage = false;
	const fake = fakes({
		queue:async () => outage ? [] : [row],
		addTags:async (_, tags) => { row = adding(row,tags); },
		start:async () => { sends++; outage = true; throw new Error("response lost"); }
	});
	const make = () => restart(cfg,fake);
	await make().poll([row]);
	outage = false;
	for (const sample of [row,torrent()]) expect(message(withImportStatus([sample],cfg.stateDir)[0]!,"Sonarr")).toContain("Check the library");
	await make().poll([row]);
	expect(row.tags).toContain(FAILED);
	let reads=0;
	fake.deps.queue=async()=>{reads++;return [row];};
	await make().poll([row]);
	const first=reads;
	await make().poll([row]);
	expect(reads).toBe(first);
	expect(sends).toBe(1);
});

it.each(["rollback","late","beforeSend"])("resumes import journal after restart at %s", async mode => {
	const cfg = config();
	let row = torrent({infohash_v1:HASH}), writes = 0, landed = false, interrupted = false;
	const fake = fakes({
		history:firstImport,
		...oneRow(()=>row,r=>row=r),
		queue:async () => {
			if (!interrupted && mode === "rollback" && row.tags?.includes(SENT)) {
				interrupted = true;
				return [];
			}
			return [row];
		},
		fileIds:async () => new Map([[12,landed ? 77 : undefined]]),
		start:async () => {
			if (mode === "beforeSend") {
				// An overlapping scanner must leave the live dispatch alone.
				await make().poll([row]);
				interrupted = !row.tags!.includes(FAILED) && row.tags!.includes(SENT);
			}
			writes++;
			throw new Error("response lost");
		}
	});
	const make = () => restart(cfg,fake);
	await make().poll([row]);
	if (mode === "beforeSend") expect(interrupted).toBe(true);
	else {
		row = {...row,infohash_v2:"c".repeat(64)};
		landed = true;
		await make().poll([row]);
		expect(row.tags).not.toContain(FAILED);
		expect(row.tags!.includes(SENT)).toBe(mode !== "rollback");
		expect(writes).toBe(mode === "rollback" ? 0 : 1);
		if(mode==="rollback"){
			await make().poll([adding(row,[SENT])]);
			expect(legacyOutstanding(cfg.stateDir,row)).toBe(false);
		}
	}
});

it("limits lost sends to two", async () => {
	let sends = 0;
	const fake = fakes({...separateEpisodes(),start:async () => { sends++; throw new Error("response lost"); }});
	await importer(fake.deps,{t:0}).poll(["a","b","c"].map(c => torrent({hash:c.repeat(40)})));
	expect(sends).toBe(2);
});

it("waits for commands without IDs", async () => {
	const fake = fakes({
		history:firstImport,
start:async () => ({})});
	const clock = {t:0}, run = importer(fake.deps,clock);
	await run.poll([torrent()]);
	const marked = adding(torrent(),[SENT]);
	clock.t = 5000;
	await run.poll([marked]);
	fake.finish(40);
	clock.t = 61000;
	await run.poll([marked]);
	expect(fake.calls).not.toContain(failureCall);
});

it.each(["early","lateAlias","lateFile","lateSelection","lateCommand","lateHistory","safe","history","active","changed","otherEpisode","newPreview","newFile"])("manual retry after restart requires independent evidence: %s", async mode => {
	const cfg = config();
	let row = torrent(), time = 1000, sends = 0;
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		start:async () => { sends++; throw new Error("no reply"); },
		history:async (_,since) => mode==="early" && Date.parse(since)===0 ? firstImport() : mode === "history" ? [{seriesId:3,episodeId:12}] : mode === "otherEpisode" ? [{seriesId:3,episodeId:98}] : [],
		commands:async () => mode === "active" ? [{name:"ManualImport",status:"queued"}] : [],
	});
	const make = () => restart(cfg,fake,()=>time);
	await make().poll([row]);
	time += 3 * 3600000;
	if (mode === "changed") fake.finish(17);
	const restarted = make();
	if (!["early","history","active","changed"].includes(mode)) {
		await restarted.authorizeRetry(HASH, SERIES);
		expect(row.tags).not.toContain(SENT);
		if(mode.startsWith("late")){
			if(mode==="lateCommand") fake.deps.commands=async()=>[{name:"ManualImport",status:"queued"}];
			else if(mode==="lateAlias") {
				const alias=V2;
				fake.deps.commands=async()=>{row={...row,infohash_v2:alias};return [];};
				fake.deps.history=async()=>[{downloadId:alias,seriesId:4,episodeId:32}];
			}
			else if(mode==="lateFile") fake.deps.commands=async()=>{fake.finish(17);return [];};
			else if(mode==="lateSelection") {
				let selected=true;
				const names=fake.deps.fileNames;
				fake.deps.fileNames=async hash=>selected ? names(hash) : [];
				fake.deps.commands=async()=>{ selected=false; return []; };
			}
			else fake.deps.history=async()=>[{downloadId:HASH}];
			for(let i=0;i<6;i++){ await make().poll([row]); time+=3600000; }
			if(mode==="lateCommand"){
				expect(sends).toBe(1);
				fake.deps.commands=async()=>[];
				await make().poll([row]);
				expect(sends).toBe(2);
				return;
			}
			expect(row.tags).toContain(FAILED);
			expect(sends).toBe(1);
			return;
		}
		if (mode === "newPreview" || mode === "newFile") {
			if (mode === "newPreview") fake.deps.preview = async () => [{...episodeItem,episodes:[{id:13}]}];
			else fake.finish(21);
			await make().poll([row]);
			expect(sends).toBe(1);
			expect(row.tags).toContain(FAILED);
			return;
		}
		await make().poll([row]);
		expect(sends).toBe(2);
	} else {
		await expect(restarted.authorizeRetry(HASH, SERIES)).rejects.toThrow();
		expect(row.tags).toContain(SENT);
		expect(sends).toBe(1);
	}
});

it.each(["other","marker"])("reconciles only a verified import after %s", async mode => {
	const cfg = config();
	let row = torrent(), landed = false;
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		history:async () => [{downloadId:"d".repeat(40),seriesId:3,episodeId:12,eventType:IMPORTED,date:new Date(0).toISOString()}],
		fileIds:async () => new Map([[12, landed ? 777 : undefined]]),
		start:async () => { throw new Error("lost"); }
	});
	const make = () => restart(cfg,fake);
	await make().poll([row]);
	if (mode === "marker") row = torrent();
	landed = true;
	await make().poll([row]);
	expect(row.tags).toContain(SENT);
	expect(row.tags).toContain(FAILED);
});

it("rejects self-authorized moves",async () => {
	let tags = [DIRECT,PENDING,SERIES];
	await expect(recoverPending({
		getTorrents:async () => [torrent({save_path:"/moved",content_path:"/moved/video.mkv",category:TV,tags:tags.join(",")})],
		addTags:async (_, values) => {tags.push(...values);},
		removeTags:async (_, values) => {tags = tags.filter(t => !values.includes(t));}
	},selection(),importState())).rejects.toThrow();
	expect(tags).toContain(PENDING);
});

it.each(["id","path","movie","other"])("checks evidence from the original dispatch after timeout: %s", async mode => {
	const movie = mode === "movie";
	const clock = {t:Date.parse("2026-12-28T23:30:00Z")};
	const date = new Date(clock.t + 5000).toISOString();
	const row = movie ? torrent({tags:"churn-direct,churn-import,churn-movie-7",content_path:"/data/churn-movies/Dune",save_path:"/data/churn-movies"}) : torrent();
	let landed = false;
	const fake = fakes({
		...(movie ? {fileNames:async () => ["Dune/Dune.mkv"], preview:async () => [{path:"/data/churn-movies/Dune/Dune.mkv",movie:{id:7}}]} : {}),
		command:async () => {throw new Error("gone");},
		fileIds:async () => new Map([[movie ? 7 : 12,landed ? 65 : undefined]]),
		history:async () => [{date,eventType:IMPORTED,...(movie ? {movieId:7} : {episodeId:12,seriesId:3}),
			downloadId:mode === "id" ? fake.started[0]?.[0]?.downloadId : undefined,
			data:{droppedPath:mode === "id" ? undefined : mode === "other" ? "/other.mkv" : fake.started[0]?.[0]?.path}}]
	});
	const run = importer(fake.deps,clock);
	await run.poll([row]);
	landed = true;
	clock.t += 61000;
	await run.poll([{...row,tags:row.tags+",churn-imported"}]);
	expect(fake.calls.includes(failureCall)).toBe(mode === "other");
	expect(fake.started[0]?.[0]?.downloadId).toBe(HASH);
});

it.each(["churn-note","churn-user-other"])("protects outstanding dispatches through restart with %s",async tag => {
	const cfg = config();
	let row = torrent(), sends = 0;
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		start:async () => { sends++; throw new Error("lost"); }
	});
	const run = () => restart(cfg,fake,()=>1000).poll([row]);
	await run();
	row = torrent({tags:torrent().tags+","+tag});
	await run();
	expect(sends).toBe(1);
	if (tag === "churn-note") expect(row.tags).toContain(FAILED);
});

it.each(["marker","partial","failed","concurrent","retry"])("protects dispatch across scanners: %s", async mode => {
	const cfg = config();
	let row = torrent(), sends = 0, t = 100, finished = false;
	const pack = mode === "partial" || mode === "failed";
	const fake = fakes({
		preview:async () => [{...episodeItem,episodes:pack ? [{id:12},{id:13}] : [{id:12}]}],
		queue:async () => [row],
		addTags:async (_, tags) => {row = {...row,tags:[...new Set([...row.tags!.split(","),...tags])].join(",")};},
		removeTags:async (_, tags) => {
			if (mode === "retry" && tags.includes(SENT)) throw new Error("outage");
			row = removing(row,tags);
		},
		start:async () => { sends++; if(mode === "retry") throw new Error("lost"); return {id:33}; },
		fileIds:async target => new Map(target.episodeIds.map(id => [id,finished && id === 12 ? 99 : undefined])),
		command:async () => ({id:33,status:mode === "failed" ? "failed" : "completed"}),
		history:async () => mode === "marker" ? [{downloadId:HASH,seriesId:3,episodeId:12,
			eventType:IMPORTED,date:new Date(500).toISOString()}] : [], commands:async () => []
	});
	const make = () => restart(cfg,fake,()=>t);
	const first = make();
	if(mode === "concurrent") {
		await Promise.all([first.poll([row]),make().poll([row])]);
	} else {
		await first.poll([row]);
		if(mode === "retry") {
			t += 7200000;
			await expect(make().authorizeRetry(HASH,SERIES)).rejects.toThrow();
			fake.deps.removeTags = async (_, tags) => {row = removing(row,tags);};
		} else {
			finished = true;
			if(mode === "marker") row = torrent();
			await first.poll([row]);
		}
		await make().poll([row]);
		await make().poll([row]);
		expect(row.tags).toContain(SENT);
		if(mode !== "marker") expect(row.tags).toContain(FAILED);
	}
	expect(sends).toBe(1);
});

it.each([0,1,2])("limits failed preparations %i",async changed => {
	let verify=0;
	let row = torrent(), t = 0, reads = 0, attempts = 0;
	const cfg = config();
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		queue:async () => {
			reads++;
			if(verify&&!--verify){ return [{...row,state:"checkingUP"}]; }
			return [row];
		},
		addTags:async (_, tags) => {
			if(tags.includes(SENT)) {attempts++; if(!changed) throw Error();verify=changed;}
			row = adding(row,tags);
		}
	});
	const make = () => restart(cfg,fake,()=>t,1000);
	const run = make();
	for (;t<12000;t+=1000) await run.poll([row]);
	expect(row.tags).toContain(FAILED);
	expect(attempts).toBe(3);
	const before = reads;
	await make().poll([row]);
	expect(reads).toBe(before);
	fake.expectStarts(0);
});

it.each(["legacyLoss","lateRemoval","legacyRepeat","lostTags","failedSwitch","repeat","aliasUncertain","during","commandRepair","lateSent","aliasAfter","ambiguousSent","gone","legacyAlias","returning","latePin","restored","retryRegrab","aliasLate","pinnedAgain","aliasReconcile","sentAgain","partialTerminal","retrySwitch","forgotten","repairLost","runningSwitch","lostSwitch","lateDeselect","pendingExpansion","vanished","tracked","round","pack","joined","twice","outage","retarget","interrupted","exhaust","incomplete","expanded","mixed","moved","history","replaced","prepared","deleted","unrelated","badPath","newId","legacyPrepared","legacyReplaced","legacyDeleted"])("resumes a verified dispatch after restart: %s",async mode => {
	const is = (...cases:string[]) => cases.includes(mode);
	const cfg = config(),dir=cfg.stateDir;
	const sent=(n:number)=>expect(sends).toBe(n);
	let t = is("round") ? 1500 : 1000, landed = false, sends = 0, queries = 0, outage = false;
	let tags:string[] = [];
	const pack = is("repeat","legacyRepeat","during","commandRepair","partialTerminal","repairLost","lateDeselect","pack","joined","twice","outage","retarget","interrupted","exhaust","incomplete","expanded","mixed","pendingExpansion");
	let missing = 0, moved = false;
	const payloads:DirectImportFile[][] = [];
	const alternateEpisode = async () => [{...episodeItem,path:FIRST,series:{id:9},episodes:[{id:18}]}];
	const row = () => torrent({...(is("tracked")&&t>1000?{save_path:"/data/churn-tv/"}:{}),...(moved ? {content_path:"/data/churn-tv/Other.mkv"} : {}),...(pack ? {content_path:"/data/churn-tv/Pack"} : {}),category:TV,tags:tags.join(",")});
	const client = {
		getTorrents:async () => [row()],
		addTags:async (_:string[],added:string[]) => {tags.push(...added);},
		removeTags:async (_:string[],removed:string[]) => {tags = tags.filter(t => !removed.includes(t));}
	};
	async function verify(ticket="second") {
		if(mode.startsWith("legacy") && ticket === "first") {
			tags = [DIRECT,SERIES,"churn-import",...(is("legacyRepeat","legacyLoss")?[mediaOwnerTag("sam")]:[])];
			return;
		}
		const media = (ticket === "second" && is("gone","returning","newId","runningSwitch","lostSwitch","retrySwitch","failedSwitch") || ticket === "third" && is("retarget","interrupted")) ? OTHER : SERIES;
		tags = [DIRECT,media,"churn-request-"+ticket,PENDING];
		const owner=is("repeat","lostTags")?mediaOwnerTag("sam"):"-";
		if(owner!=="-") tags.push(owner);
		await recoverPending(client,{...selection(),media,owner},dir);
	}
	if(is("lateSent")){
		migrate(dir,[torrent()]);
		migrate(dir,[adding(torrent(),[SENT])]);
	}
	if(is("aliasAfter")){
		const prior=adding(torrent({hash:V2}),[SENT]);
		migrate(dir,[prior]);
		const rows=[{...prior,infohash_v1:HASH}];
		await restart(cfg,fakes({queue:async()=>rows}),()=>t).poll(rows);
	}
	if (mode.endsWith("Alias") || is("aliasLate")) migrate(dir,[torrent(),adding(torrent({hash:V2}),[SENT])]);
	if (is("sentAgain","ambiguousSent")) {
		if(is("sentAgain")) migrate(dir,[]);
		migrate(dir,[adding(torrent(),is("sentAgain")?[SENT]:[SENT,"churn-series-11"])]);
	}
	if (is("restored")) {
		migrate(dir,[]);
		tags=[DIRECT,SERIES,"churn-import"];
		expect(approved(dir,row())).toBe(false);
		await recoverPending(client,selection(),dir);
		expect(approved(dir,row())).toBe(true);
		return;
	}
	if (is("latePin")) {
		const alias=V2;
		tags=[DIRECT,SERIES,"churn-request-other",PENDING];
		await recoverPending({...client,getTorrents:async()=>[{...row(),hash:alias,content_path:"/data/churn-tv/other.mkv"}]},
			{hash:alias,media:SERIES,owner:"-",coverage:"-"},dir);
	}
	await verify("first");
	if (is("moved")) {
		moved = true;
		await expect(recoverPending(client,selection(),dir)).rejects.toThrow();
		return;
	}
	const fake = fakes({
		...(pack ? {fileNames:async () => is("expanded","mixed","pendingExpansion") && !missing ? ["Pack/a.mkv"] : ["Pack/a.mkv","Pack/b.mkv"]} : {}),
		preview:async () => outage ? [] : pack ? (is("joined")
			? [{...episodeItem,path:FIRST,episodes:[{id:12},{id:13}]}]
			: [12,13].map((id,i) => ({...episodeItem,path:"/data/churn-tv/Pack/"+(i ? "b" : "a")+".mkv",episodes:[{id}]}))) : tags.includes(OTHER) ? [{...episodeItem,series:{id:9},episodes:[{id:18}]}] : [episodeItem],
		queue:async () => outage && !is("outage") && !is("retarget") ? [] : [row()],
		addTags:async (_,added) => {tags.push(...added); if(is("prepared","legacyPrepared") && t === 1000) outage = true;},
		removeTags:async (_,removed) => {tags = tags.filter(t => !removed.includes(t));},
		start:async (_,files) => { payloads.push(files); sends++; if((is("retryRegrab","retrySwitch") && sends === 1) || (is("repairLost") && sends === 2) || is("legacyLoss","lostTags","lostSwitch","aliasUncertain","history","replaced","legacyReplaced")) throw new Error("lost"); return {id:99}; },
		fileIds:async target => pack ? new Map(target.episodeIds.map(id=>[id,landed && id !== missing && !(is("mixed") && id === 13) && id !== 14 ? id+50 : undefined])) : target.arrId === 9 ? new Map([[18,undefined]]) : new Map([[12,landed ? 77 : undefined]]),
		command:async (_,id) => {queries++; return {id,status:landed ? "completed" : "queued"};},
		commands:async () => [],
		history:async (_,since) => landed ? (pack ? [12,13] : [12]).map(episodeId=>({seriesId:3,episodeId,eventType:IMPORTED,data:is("badPath")?{droppedPath:"/wrong"}:undefined,downloadId:is("unrelated") ? "d".repeat(40) : HASH,date:new Date(is("repairLost","round") ? 1000 : t).toISOString()})).filter(h=>Date.parse(h.date)>=Date.parse(since)) : []
	});
	const make = () => restart(cfg,fake,()=>t);
	const retry=(media=SERIES)=>make().authorizeRetry(HASH,media);
	const poll = async (n=1) => { while(n--) await make().poll([row()]); };
	if(is("latePin")) {
		fake.deps.queue=async()=>[tags.includes(SENT)?{...row(),infohash_v1:HASH,infohash_v2:V2}:row()];
		await poll();
		sent(0);
		return;
	}
	if(is("aliasLate","legacyAlias")) {
		let reveal=false;
		fake.deps.queue=async()=>[reveal ? {...row(),infohash_v1:HASH,infohash_v2:V2} : row()];
		fake.deps.preview=async()=>{ reveal=true; return [episodeItem]; };
		await poll();
		sent(0);
		return;
	}
	if(is("pinnedAgain")){
		tags=[DIRECT,"churn-request-second",PENDING,SERIES];
		const magnet={...client,getTorrents:async()=>[{...row(),state:"metaDL",content_path:"/data/churn-tv/temporary"}]};
		await recoverPending(magnet,selection(),dir);
		expect(approved(dir,row(),true)).toBe(true);
		moved=true;
		expect(approved(dir,row(),true)).toBe(false);
		return;
	}
	await poll();
	t += 1000;
	const no=async()=>{throw Error("unexpected submission")};
	const grab=(id:string)=>grabTorrentDirect(cfg,{infoHash:HASH,downloadUrl:"https://example.test/file"},
		{kind:"series",arrId:3,title:"Show"},
		{actor:{id,name:id,isAdmin:false},client:{...client,getDefaultSavePath:async()=>"/data",ensureCategory:async()=>{},addTorrent:no,deleteRequestTag:no}});
	if(is("lostTags","legacyLoss")){
		tags=tags.filter(t=>t!==SENT && t!==FAILED);
		await expect(grab("sam")).rejects.toMatchObject({code:"download_needs_attention"});
		return;
	}
	if(is("replaced","legacyReplaced","prepared","legacyPrepared")) {
		outage = false;
		await verify();
		await poll();
		if(is("replaced","legacyReplaced")) {
			sent(1);
			t += 7200000;
			await retry();
		}
		await poll();
		sent(is("prepared","legacyPrepared") ? 1 : 2);
		return;
	}
	if(is("sentAgain","ambiguousSent","aliasAfter","lateSent")){
		sent(0);
		await retry();
		await poll();
		landed=true;
		await poll();
		landed=false;
		await verify();
		await poll();
		sent(2);
		return;
	}
	if(is("partialTerminal")){
		fake.deps.command=async()=>({id:99,name:"ManualImport",status:"failed",queued:new Date(t).toISOString(),body:{files:[payloads[0]![0]!]}});
		await poll();
		t+=7200000;
		await poll();
		sent(1);
		return;
	}
	if(is("aliasReconcile","aliasUncertain")){
		tags.push(FAILED);
		landed=is("aliasReconcile"); if(!landed) t += 7200000;
		let disclose=!landed; fake.deps.queue=async()=>[disclose ? {...row(),infohash_v1:HASH,infohash_v2:V2} : row()];
		const history=fake.deps.history!;
		fake.deps.history=async(service,since)=>{
			disclose=true;
			return history(service,since);
		};
		await poll();
		if(landed) expect(tags).not.toContain(FAILED);
		const changed=()=>({...row(),hash:V2});
		tags=[DIRECT,SERIES,PENDING];
		await recoverPending({...client,getTorrents:async()=>[changed()]},{hash:V2,media:SERIES,owner:"-",coverage:"-"},dir);
		fake.deps.queue=async()=>[changed()];
		await make().poll([changed()]);
		sent(1);
		return;
	}
	if(is("retryRegrab")) {
		t+=7200000;
		await retry();
		await verify();
		landed=true;
		await poll();
		sent(1);
		return;
	}
	if(is("retrySwitch")){
		await verify();
		await poll();
		t+=7200000;
		await retry(OTHER);
		landed=true;
		fake.deps.history=async()=>[{episodeId:12,seriesId:3}];
		await poll();
		sent(1);
		return;
	}
	if (is("forgotten")) {
		tags=[PENDING,DIRECT,SERIES];
		moved=true;
		await expect(recoverPending(client,selection(),dir)).rejects.toThrow();
		return;
	}
	if(is("failedSwitch")){
		await verify();
		fake.deps.command=async()=>({id:99,name:"ManualImport",status:"failed",queued:new Date(1000).toISOString(),body:{files:payloads[0]!}});
		await poll();
		t+=600000;
		await poll();
		expect(payloads[1]?.[0]?.seriesId).toBe(9);
		return;
	}
	if (is("runningSwitch","lostSwitch")) {
		await verify();
		await poll();
		sent(1);
		if (is("runningSwitch")) expect(queries).toBe(1);
		else expect(tags).toContain(FAILED);
		landed = true;
		t+=15000;
		for (let i=0;i<6;i++) await poll();
		expect(tags).not.toContain(SENT);
		expect(tags).toContain(FAILED);
		landed = false;
		await retry(OTHER);
		await poll();
		sent(2);
		return;
	}
	if(is("pendingExpansion")) {
		missing = 13;
		await verify();
		await poll();
		landed = true;
		await poll(3);
		expect(payloads[1]?.map(file => file.episodeIds)).toEqual([[13]]);
		return;
	}
	if(is("lateRemoval")){
		landed=true;
		fake.deps.history=async()=>{landed=false;return [{...((await firstImport())[0]!),date:new Date(t).toISOString()}]};
		await poll();
		expect(tags).toContain(FAILED);
		return;
	}
	if(is("vanished")) {
		landed = true;
		fake.deps.fileIds = async () => new Map([[12,undefined]]);
		await poll();
		t += 7200000;
		await poll();
		sent(1);
		expect(tags).toContain(FAILED);
		return;
	}
	if(is("tracked")) {
		await poll();
		expect(queries).toBe(1);
		expect(tags).not.toContain(FAILED);
	}
	if (is("repairLost")) {
		landed = true;
		await poll();
		missing=13;
		t+=3600000;
		await verify();
		await poll();
		sent(2);
		t+=7200000;
		await retry();
		await poll();
		expect(payloads[2]?.map(f=>f.episodeIds)).toEqual([[13]]);
		return;
	}
	landed = true;
	await poll();
	if(pack) {
		expect(tags).not.toContain(FAILED);
		missing = is("mixed") ? 12 : 13;
		outage = is("outage","retarget");
		if(is("repeat","legacyRepeat")) {
			await poll();
			sent(1);
			await expect(grab("other")).rejects.toThrow();
			await poll();
			expect(tags).toContain(SENT);
			await grab("sam");
			await poll();
		} else await verify();
		if(is("commandRepair")){
			fake.deps.history=async()=>[];
			fake.deps.command=async()=>({id:99,name:"ManualImport",status:"failed",queued:new Date(t).toISOString(),body:{files:payloads.at(-1)!}});
			for(let i=0;i<3;i++) { t+=200000; await poll(2); }
			expect(tags).toContain(FAILED);
			await retry();
			await poll();
			sent(5);
			expect(payloads.at(-1)?.flatMap(f=>f.episodeIds)).toEqual([13]);
			return;
		}
		if(is("interrupted")){
			fake.deps.queue=async()=>tags.includes(SENT)?[]:[row()];
			await poll();
			expect(tags).toContain(SENT);
			fake.deps.queue=async()=>[row()];
			await verify("third");
			fake.deps.preview=alternateEpisode;
			await poll();
			sent(1);
			expect(tags).toContain(FAILED);
			return;
		}
		if (is("lateDeselect")) {
			let deselected = false;
			fake.deps.fileNames = async () => deselected ? ["Pack/a.mkv"] : ["Pack/a.mkv","Pack/b.mkv"];
			const prior = fake.deps.fileIds;
			fake.deps.fileIds = async target => {
				if (tags.includes(SENT)) deselected = true;
				return prior(target);
			};
			await poll();
			expect(deselected).toBe(true);
			sent(1);
			expect(tags).not.toContain(SENT);
			return;
		}
		if (is("incomplete")) fake.deps.preview = async () => [{...episodeItem,path:FIRST,episodes:[{id:14}]}];
		if (!is("exhaust")) await poll();
		if(is("exhaust")) {
			const saved = fake.deps.preview;
			fake.deps.preview = async () => [];
			// Use a new ticket for the failing attempt.
			await verify("exhausted");
			for(let i=0;i<4;i++) { t += 200000; await poll(); }
			expect(tags).toContain(FAILED);
			fake.deps.preview = saved;
			await retry();
			await poll();
			expect(payloads.at(-1)?.flatMap(f => f.episodeIds)).toEqual([13]);
			return;
		}
		if(is("incomplete")) {
			sent(1);
			return;
		}
		if(is("retarget")) {
			outage = false;
			await verify("third");
			let firstRead = true;
			fake.deps.queue = async () => { if(firstRead) { firstRead = false; return []; } return [row()]; };
			fake.deps.preview = alternateEpisode;
			fake.deps.fileIds = async target => target.arrId === 9 ? new Map([[18,undefined]]) : new Map([[12,62],[13,undefined]]);
			await poll(3);
			expect(tags).toContain(FAILED);
			await expect(retry(OTHER)).rejects.toThrow();
			fake.deps.fileIds = async () => new Map([[13,undefined]]);
			await expect(retry(OTHER)).rejects.toThrow();
			fake.deps.fileIds = async target => target.arrId === 9 ? new Map([[18,undefined]]) : new Map([[12,undefined],[13,undefined]]);
			await retry(OTHER);
			expect(tags).not.toContain(FAILED);
			await poll();
			sent(2);

			return;
		}
		if(is("outage")) {
			outage = false;
			await verify("third");
			await poll();
		}
		if(is("during")){
			missing=12;
			for(let i=0;i<4;i++) { t+=300000; await poll(); }
			expect(payloads[2]?.flatMap(f=>f.episodeIds)).toEqual([12]);
			return;
		}
		if(is("twice")) {
			missing = 0;
			await poll();
			missing = 12;
			await verify("third");
			await poll();
		}
		expect(payloads.slice(1).flatMap(files => files.flatMap(f => f.episodeIds))).toEqual(is("joined") ? [] : is("twice") ? [13,12] : is("mixed") ? [12,13] : [13]);
		return;
	}
	if (is("unrelated","badPath")) {
		expect(tags).toContain(FAILED);
		sent(1);
		return;
	}
	if (is("gone","returning","newId","deleted","legacyDeleted")) {
		landed = false;
		await verify();
		const ids=fake.deps.fileIds;
		if(is("gone")) fake.deps.fileIds=async t=>{if(t.arrId===3) throw new UpstreamError("sonarr","http","gone",404);return ids(t);};
		const preview=fake.deps.preview;
		if(is("returning")) fake.deps.preview=async(...a)=>{landed=true;return preview(...a);};
		await poll();
		sent(is("returning")?1:2);
		return;
	}
	expect(tags).not.toContain(FAILED);
	tags = tags.filter(t => t !== SENT);
	await poll();
	expect(tags).toContain(SENT);
	sent(1);
});

it("rechecks selection before sending",async () => {
	let selected = true;
	const fake = fakes({
		fileNames:async () => selected ? [VIDEO] : [],
		preview:async () => {selected = false; return [episodeItem];}
	});
	await importer(fake.deps,{t:100}).poll([torrent()]);
	fake.expectStarts(0);
	expect(fake.calls).toContain(undoCall);
});

it.each([0,1,2,3,4,5])("limits retries after restart %s",async changed => {
	const cfg = config();
	let row = torrent(), t = 1000;
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		command:async () => ({id:77,name:"ManualImport",body:{files:[{path:episodeItem.path!,downloadId:HASH,seriesId:3,episodeIds:[12]}]},queued:new Date(t).toISOString(),status:"failed"})
	});
	const preview=fake.deps.preview;
	if(changed===4) fake.deps.history=async(_,date)=>Date.parse(date) ? [] : firstImport();
	if(changed===5) fake.deps.preview=async()=>[];
	if(changed>=4) fake.deps.fileIds=async()=>new Map([[12,55]]);
	if(changed===1 || changed===2) fake.deps.fileNames=async()=>{
		if(!row.tags!.includes(SENT)) return [VIDEO];
		if(changed===2) throw Error();
		return [];
	};
	const poll = () => restart(cfg,fake,()=>t,1000).poll([row]);
	for (let i=0;i<5;i++) {
		await poll();
		await poll();
		await poll();
		if(changed===3) {
			fake.finish(19);
			expect(fake.started.length).toBe(1);
		} else expect(fake.started.length).toBe(changed && changed!==4?0:Math.min(3,i+1));
		t += 1500;
	}
	expect(row.tags).toContain(FAILED);
	if(changed && changed<4) return;
	fake.deps.preview=preview;
	await restart(cfg,fake,()=>t).authorizeRetry(HASH,SERIES);
	await poll();
	expect(fake.started.length).toBe(changed===5?1:4);
});

it("retains late aliases",async () => {
	let row = torrent({infohash_v2:"c".repeat(64)});
	const fake = fakes({
		queue:async () => [row],
		addTags:async (_,tags) => {row = {...row,tags:row.tags+","+tags.join(","),infohash_v2:"d".repeat(64)};}
	});
	await importer(fake.deps,{t:0}).poll([torrent()]);
	fake.expectStarts(0);
});

it.each(["legacy","corrected","reselected","existing"])("allows checked recovery without a retry budget: %s",async mode => {
	const cfg = config();
	let row = mode !== "corrected" ? adding(torrent(),[FAILED]) : torrent({content_path:undefined});
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		commands:async () => [],history:async () => []
	});
	const run = () => restart(cfg,fake,()=>1000);
	await run().poll([row]);
	expect(row.tags).toContain(FAILED);
	row = {...row,content_path:torrent().content_path};
	await run().authorizeRetry(HASH,SERIES);
	if (mode === "reselected" || mode === "existing") {
		if (mode === "reselected") fake.deps.preview = async () => [{...episodeItem,episodes:[{id:13}]}];
		else fake.finish(17);
		fake.deps.fileIds = async target => new Map(target.episodeIds.map(id=>[id,mode === "existing" ? 17 : undefined]));
		await run().poll([row]);
		fake.expectStarts(0);
		expect(row.tags).toContain(FAILED);
		return;
	}
	await run().poll([row]);
	fake.expectStarts(1);
});

it.each([true,false])("preserves uncertain dispatch after restart (alias only in preview: %s)",async hidden => {
	const cfg = config();
	let row = torrent({infohash_v2:"b".repeat(64)}), sends = 0;
	const fake = fakes({
		...oneRow(()=>row,r=>row=r),
		start:async () => {sends++; throw new Error("lost");}
	});
	const poll = (snapshot:Torrent) => restart(cfg,fake,()=>1000).poll([snapshot]);
	await poll(row);
	row = torrent({hash:"b".repeat(40),infohash_v2:"b".repeat(64)});
	await poll(hidden?{...row,infohash_v2:undefined}:row);
	expect(sends).toBe(1);
});

it.each([-1,0,1.5,NaN,Infinity])("defers an unknown baseline %s",async id=>{
	const fake=fakes({fileIds:async()=>new Map([[12,id]])});
	await importer(fake.deps,{t:0}).poll([torrent()]);
	fake.expectStarts(0);
	expect(fake.calls).not.toContain("add aaaa "+SENT);
});

it.each([SERIES,"churn-movie-7"])("serializes different hashes for %s across restart",async tag=>{
	const cfg=config(), tags="churn-direct,churn-import,"+tag;
	const save_path=tag===SERIES?"/data/churn-tv":"/data/churn-movies", path=save_path+"/"+VIDEO;
	const rows=["a","b"].map(c=>torrent({tags,hash:c.repeat(40),save_path,content_path:path}));
	const fake=fakes({queue:async()=>rows,preview:async()=>[{...episodeItem,path,movie:{id:7}}],
		addTags:async(hash,added)=>{const i=rows.findIndex(r=>r.hash===hash);rows[i]=adding(rows[i]!,added);}});
	await restart(cfg,fake).poll(rows);
	fake.expectStarts(1);
	rows.shift();
	await restart(cfg,fake).poll(rows);
	fake.expectStarts(1);
});

it("protects newly arrived files",async()=>{
	let reads=0,row=torrent();
	const cfg=config();
	const fake=fakes({...oneRow(()=>row,r=>row=r),fileIds:async()=>new Map([[12,reads++ ? 77 : undefined]]),
		addTags:async(_,tags)=>{if(tags.includes(FAILED)) throw Error(); row=adding(row,tags);}});
	for(const t of [0,500000]) await restart(cfg,fake,()=>t).poll([row]);
	fake.expectStarts(0);
	row=adding(row,[FAILED]);
	await expect(restart(cfg,fake,()=>500001).authorizeRetry(HASH,SERIES)).rejects.toThrow();
});

it("defers incomplete pack baselines",async () => {
	const fake = fakes({
		preview:async () => [{...episodeItem,episodes:[{id:12},{id:13}]}],
		fileIds:async () => new Map([[12,undefined]])
	});
	await importer(fake.deps,{t:5000}).poll([torrent()]);
	fake.expectStarts(0);
});

it.each(["older","source","history","library","missing"])("refuses unproven legacy retry: %s",async mode => {
	const cfg = config();
	let row = adding(torrent(),[FAILED]);
	const fake = fakes({
		queue:async () => [row],
		history:async () => mode==="older"?[{episodeId:12,downloadId:"d".repeat(64),data:{droppedPath:"/old"},date:new Date(0).toISOString()}]:mode==="source"?[{episodeId:99,data:{droppedPath:episodeItem.path!}}]:mode === "history" ? [{seriesId:3,episodeId:12,downloadId:HASH}] : [],
		fileIds:async () => mode === "missing" ? new Map() : new Map([[12,mode === "library" ? 17 : undefined]]),
		removeTags:async (_,tags) => {row = removing(row,tags);}
	});
	migrate(cfg.stateDir,[row]);
	const retry=restart(cfg,fake,()=>5000).authorizeRetry(HASH,SERIES);
	if (mode==="older") return expect(retry).resolves.toBeUndefined();
	await expect(retry).rejects.toThrow();
	expect(row.tags).toContain(FAILED);
});

it.each(["checkingUP","moving","checkingResumeData","expanded"])("restarts preview on a changed transfer: %s",async mode => {
	let previewed = false;
	const fake = fakes({
		fileNames:async () => previewed && mode === "expanded" ? [VIDEO,"next.mkv"] : [VIDEO],
		preview:async () => {previewed = true; return [episodeItem];},
		...(mode === "expanded" ? {} : {queue:async () => [torrent({state:mode})]})
	});
	await importer(fake.deps,{t:0}).poll([torrent()]);
	fake.expectStarts(0);
	if (mode !== "expanded") expect(fake.calls).not.toContain("add aaaa churn-imported");
});

it("retires unsent work after marker timeout",async () => {
	const cfg = config();
	let t = 0, row = torrent(), lost = false;
	const fake = fakes({
		queue:async () => { if(lost) {lost = false; throw new Error("outage");} return [row]; },
		removeTags:async (_,tags) => {row = removing(row,tags);},
		addTags:async (_,tags) => {
			if(tags.includes(SENT)) throw new Error("not saved");
			row = adding(row,tags);
			lost = true;
		}
	});
	const make = () => restart(cfg,fake,()=>t,1000);
	for (;t<7000;t+=1000) await make().poll([row]);
	expect(row.tags).toContain(FAILED);
	await make().authorizeRetry(HASH,SERIES);
	expect(row.tags).not.toContain(FAILED);
});

it.each([true,false])("refuses a legacy dispatch under another title %s",async sent=>{
	const cfg=config();
	migrate(cfg.stateDir,[sent ? adding(torrent(),[SENT]) : torrent()]);
	let row=sent ? torrent({tags:"churn-direct,churn-import,churn-series-9"}) : torrent({content_path:"/data/churn-tv/moved.mkv"});
	await expect(recoverPending({
		getTorrents:async()=>[row],
		addTags:async(_,tags)=>{row=adding(row,tags);},
		removeTags:async(_,tags)=>{row=removing(row,tags);}
	},{hash:HASH,media:sent?OTHER:SERIES,owner:"-",coverage:"-"},cfg.stateDir)).rejects.toThrow();
});

it("pins the first verified path",async () => {
	const cfg = config();
	const recover = (file:string) => {
		let tags = [DIRECT,SERIES,"churn-request-shared",PENDING];
		return recoverPending({
			getTorrents:async () => [torrent({category:TV,content_path:"/data/churn-tv/"+file,tags:tags.join(",")})],
			addTags:async (_,added) => {tags.push(...added);},
			removeTags:async (_,removed) => {tags = tags.filter(t => !removed.includes(t));}
		},selection(),cfg.stateDir);
	};
	const results = await Promise.allSettled([recover("a.mkv"),recover("b.mkv")]);
	expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
	const row=adding(torrent(),[SENT]);
	migrate(cfg.stateDir,[row]);
	await expect(restart(cfg,fakes({queue:async()=>[row]}),()=>0).authorizeRetry(HASH,SERIES)).rejects.toThrow();
	expect(approved(cfg.stateDir,row)).toBe(false);
});

it("rejects staged legacy tags", async () => {
	const cfg = config();
	let row = torrent({tags:"churn-direct,churn-series-3,churn-request-one,churn-unverified",category:TV});
	const fake = fakes(oneRow(()=>row,r=>row=r));
	const run = () => restart(cfg,fake).poll([row]);
	await run();
	row = torrent({category:TV});
	await run();
	fake.expectStarts(0);
});
it.each(["wrongId","wrongType","wrongDate","missingEvidence","nearby","wrongTarget","wrongSeries","noTransfer"])("refuses reused command after restart: %s",async mode=>{
	const cfg = config();
	let row=torrent(),t=500000;
	const fake=fakes({
		...oneRow(()=>row,r=>row=r),
		command:async()=>({id:mode==="wrongId"?15:77,name:mode==="wrongType"?"RefreshSeries":"ManualImport",queued:mode==="missingEvidence"?undefined:new Date(mode==="wrongDate"?0:mode==="nearby"?620000:500000).toISOString(),status:"completed",
			body:{files:[{path:episodeItem.path!,downloadId:mode==="noTransfer"?undefined:HASH,
				seriesId:mode==="wrongSeries"?4:3, episodeIds:[mode==="wrongTarget"?13:12]}]}})
	});
	const poll=()=>restart(cfg,fake,()=>t).poll([row]);
	await poll();
	await poll();
	t+=7200000;
	await poll();
	fake.expectStarts(1);
	expect(row.tags).toContain(FAILED);
});

it.each(["metaDL","queuedDL","pausedDL","stoppedDL"])("pins final legacy metadata after %s", async state=>{
	const cfg=config();
	migrate(cfg.stateDir,[torrent({state,has_metadata:false,content_path:state==="metaDL"?"":"/data/churn-tv/tmp"})]);
	expect(approved(cfg.stateDir,torrent(),true)).toBe(true);
	expect(approved(cfg.stateDir,torrent({content_path:"/data/churn-tv/other.mkv"}),true)).toBe(false);
});

it.each([SENT,FAILED])("preserves legacy completion when a marker disappears: %s",async marker=>{
	const cfg=config();
	let row=torrent({tags:torrent().tags+","+marker});
	const fake=fakes(oneRow(()=>row,r=>row=r));
	const poll=()=>restart(cfg,fake).poll([row]);
	await poll();
	expect(message(withImportStatus([row],cfg.stateDir)[0]!,"Sonarr")).toContain("could not confirm");
	row=torrent();
	await poll();
	fake.expectStarts(0);
	await restart(cfg,fake).authorizeRetry(HASH,SERIES);
	await poll();
	await poll();
	fake.expectStarts(1);
});

it.each(["tv","movies",TV,"churn-movies","old"])("keeps %s grant",c=>{
	const cat=c==="old"?"tv":c,d=importState(),save_path="/data/"+(c==="old"?TV:c.replace("churn-",""));
	const row=torrent({category:cat,save_path,content_path:save_path+"/a"});
	migrate(d,[row]);
	expect(approved(d,{...row,category:cat.endsWith("movies")?"churn-movies":TV})).toBe(true);
});

it.each(["custom","snapshot","late","v2",SENT,FAILED,"sentMeta","failedMeta"])("checked legacy recovery %s",async late=>{
	const cfg=config();
	if(late.endsWith("Meta")) migrate(cfg.stateDir,[adding(torrent({state:"metaDL"}),[late==="sentMeta"?SENT:FAILED])]);
	else if(late!=="snapshot") migrate(cfg.stateDir,late==="late"?[torrent()]:[]);
	let row:Torrent=adding(torrent(late==="v2"?{infohash_v2:HASH+"e".repeat(24)}:{}),[late===FAILED||late==="failedMeta"?FAILED:SENT]);
	const fake=fakes(oneRow(()=>row,r=>row=r));
	const make=()=>restart(cfg,fake);
	fake.deps.queue=async()=>[{hash:"c".repeat(40),save_path:1} as never,row];
	if(late==="custom"){
		row.save_path="/disk/churn-tv";
		row.content_path=row.save_path+"/"+VIDEO;
		fake.deps.preview=async()=>[{...episodeItem,path:row.content_path!}];
		fake.deps.root=async()=>"/disk";
	}
	if(late==="late") await make().snapshot?.([row]);
	else await make().poll([row]);
	if(late==="late") expect(legacyOutstanding(cfg.stateDir,row)).toBe(true);
	fake.expectStarts(0);
	await make().authorizeRetry(HASH,SERIES);
	if(late===SENT) expect(approved(cfg.stateDir,{...row,infohash_v1:"b".repeat(40)},true)).toBe(false);
	if(late!=="v2") row={...row,infohash_v1:HASH,infohash_v2:V2};
	await make().poll([row]);
	await make().poll([row]);
	fake.expectStarts(1);
});

it("reads grants once",()=>{
	const d=importState(),r=torrent();
	migrate(d,[r]);
	withGrants(()=>{
		expect(approved(d,r)).toBe(true);
		unlinkSync(d+"/verified-imports/legacy-v1.json");
		for(let i=0;i<500;i++) expect(approved(d,r)).toBe(true);
	});
	expect(approved(d,r)).toBe(false);
});

it("skips terminal queue reads",async()=>{
	const cfg=config();
	const rows=[adding(torrent(),[SENT]),adding(torrent({hash:"b".repeat(40)}),[FAILED])];
	let reads=0;
	const fake=fakes({queue:async()=>{reads++;return rows;}});
	for(const t of [1,2]) await restart(cfg,fake,()=>t).poll(rows);
	expect(reads).toBe(0);
	expect(fake.calls).toEqual([]);
});

it("retries malformed snapshots",()=>{
	const cfg=config();
	for(const root of ["","x","/","/a/../b"]) expect(()=>migrate(cfg.stateDir,[torrent()],false,root)).toThrow();
	expect(()=>migrate(cfg.stateDir,{} as never)).toThrow();
	migrate(cfg.stateDir,[torrent(),{hash:"b".repeat(40)}]);
	expect(approved(cfg.stateDir,torrent())).toBe(true);
});
it.each(["tv",TV])("never imports while in a watched category after %s",async category=>{
	const cfg=config();
	migrate(cfg.stateDir,[torrent({category})]);
	let row=torrent({category:"tv"});
	const fake=fakes(oneRow(()=>row,r=>row=r));
	await restart(cfg,fake).poll([row]);
	fake.expectStarts(0);
});

it.each([{},torrent({hash:undefined}),torrent({category:""}),torrent({save_path:""}),...["tv","movies",TV].map(category=>torrent({category,tags:undefined}))])("waits for complete legacy rows %j",async row=>{
	const cfg=config();
	expect(()=>migrate(cfg.stateDir,[row])).toThrow();
	migrate(cfg.stateDir,[torrent()]);
	expect(approved(cfg.stateDir,torrent())).toBe(true);
	const fake=fakes();
	const rows=[null as never,{hash:42} as never,torrent(),null as never];
	await createDirectImporter(cfg,{deps:{...fake.deps,queue:async()=>rows,
		addTags:async(_,tags)=>{rows[2]!.tags+=","+tags.join(",");},
		removeTags:async(_,tags)=>{rows[2]!.tags=rows[2]!.tags!.split(",").filter(t=>!tags.includes(t)).join(",");}
	}}).poll(rows);
	fake.expectStarts(1);
});

it.each(["churn-series-4","churn-movie-7","churn-user-0123456789abcdef,churn-user-abcdef0123456789","churn-covers-s1,churn-covers-s2"])("rejects ambiguous legacy metadata %s",extra=>{
	for(const tags of [torrent().tags+","+extra,extra+","+torrent().tags]){
		const dir=importState(), row=torrent({tags});
		migrate(dir,[row]);
		expect(approved(dir,row)).toBe(false);
	}
});

it("pins legacy aliases",()=>{
	const dir=importState();
	migrate(dir,[torrent({infohash_v2:V2})]);
	expect(approved(dir,torrent({infohash_v2:"f".repeat(64)}))).toBe(false);
	expect(approved(dir,torrent())).toBe(false);
});

it.each([0,1,2,3])("rejects identity or metadata loss %i",async n=>{
	const c=config();
	let r=torrent(),i=0;
	migrate(c.stateDir,[r]);
	if(!n) r.infohash_v1="b".repeat(40);
	const f=fakes({...oneRow(()=>r,t=>r=t),queue:async()=>[{...r,has_metadata:++i!==n}]});
	await restart(c,f,()=>0).poll([r]);
	expect(f.started).toHaveLength(0);
});

it.each(["save_path","content_path","category"])("isolates invalid %s",field=>{
	const dir=importState(),bad=torrent({hash:V2,[field]:123});
	expect(()=>migrate(dir,[bad,torrent({hash:undefined}),torrent()])).toThrow();
	migrate(dir,[bad,torrent()]);
	expect(approved(dir,bad)).toBe(false);
	expect(approved(dir,torrent())).toBe(true);
});
it("rejects grants inside the library",()=>{
	const d=importState(),r=torrent({save_path:"/library",content_path:"/library/"+VIDEO});
	migrate(d,[r]);
	expect(approved(d,r)).toBe(false);
});

const indexFile=(dir:string,id:string)=>dir+"/alias-"+createHash("sha256").update(id).digest("hex");
it("isolates broken journal aliases during migration",async()=>{
	const cfg=config(), dir=cfg.stateDir+"/import-journal";
	const hash="b".repeat(40), rows=[adding(torrent({hash,content_path:"/data/churn-tv/other.mkv"}),[SENT]),torrent()];
	mkdirSync(dir);
	writeFileSync(indexFile(dir,hash),"broken");
	const fake=fakes({queue:async()=>rows,addTags:async(_,tags)=>{rows[1]=adding(rows[1]!,tags);}});
	await restart(cfg,fake).poll(rows);
	fake.expectStarts(1);
});

it("retains uncertain secondary IDs when an alias is damaged",async()=>{
	const cfg=config(), dir=cfg.stateDir+"/import-journal", alias="c".repeat(64);
	migrate(cfg.stateDir,[]);
	const rows=[adding(torrent({infohash_v2:alias}),[SENT])];
	mkdirSync(dir);
	writeFileSync(indexFile(dir,HASH),"bad");
	const fake=fakes({queue:async()=>rows});
	await restart(cfg,fake).poll(rows);
	fake.expectStarts(0);
	expect(legacyOutstanding(cfg.stateDir,torrent({hash:alias}))).toBe(true);
});

it.each(["","churn-movie-2"])("flags unusable mapping %s",tag=>{
	const dir=importState(),row=torrent({category:"churn-tv",tags:"churn-direct,churn-import,"+tag});
	migrate(dir,[row]);
	expect(message(withImportStatus([row],dir)[0]!,"Sonarr")).toContain("not verified");
});

it.each([true,false])("keeps a fleeting dispatch: %s",async failed=>{
	const cfg=config(), row=torrent(), fake=fakes({queue:async()=>[row]});
	migrate(cfg.stateDir,[row]);
	if(failed) await restart(cfg,fakes({queue:fake.deps.queue,preview:async()=>[]})).poll([row]);
	await restart(cfg,fake).poll([adding(row,[SENT])]);
	expect(legacyOutstanding(cfg.stateDir,row)).toBe(true);
});
it("rejects stale aliases",async()=>{
	const cfg=config();
	let row=torrent();
	const run=restart(cfg,fakes(oneRow(()=>row,r=>row=r)),()=>0);
	await run.poll([row]);
	await run.poll([{...row,infohash_v2:V2}]);
	expect(existsSync(indexFile(cfg.stateDir+"/import-journal",V2))).toBe(false);
});
