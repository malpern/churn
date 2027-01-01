import { claim } from "../src/import-records.js";
import { importState } from "./import-state.js";
import { awaitsDirectImport } from "../src/direct-import.js";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config.js";
import {
  DIRECT_MOVIE_CATEGORY,
  DIRECT_TV_CATEGORY,
  grabTorrentDirect,
  migrateDirectDownloadCategories,
  coverageTag,
  isExecutableFilename,
  mediaDownloadTag,
  mediaOwnerTag,
  parseCoverageTag,
  parseMediaDownloadTag,
  type GrabQuota,
} from "../src/direct-grab.js";
import {
  approved,
  boundTicket,
} from "../src/import-permission.js";
import { ApiError } from "../src/errors.js";
import type { ReleaseBlacklist } from "../src/release-blacklist.js";
import type { AuthUser } from "../src/auth.js";


function config(): AppConfig {
  return {
    stateDir: importState(), requestTimeoutMs: 500,
    qbittorrent: {
      url: "http://qbittorrent.test:8080",
      apiKey: "qbt-test-key",
    },
    services: {},
  } as unknown as AppConfig;
}

const release = {
  title: "Dune.2021.1080p.BluRay.x264",
  infoHash: "abc123abc123abc123abc123abc123abc123abcd",
  magnetUrl: "magnet:?xt=urn:btih:abc123abc123abc123abc123abc123abc123abcd&dn=Dune.2021.1080p.BluRay.x264",
};

describe("executable file guard", () => {
  it("matches executable extensions regardless of path, case, or trailing noise", () => {
    for (const name of [
      "Avengers.Doomsday.2026.1080p.WEB.h264-GRACE.exe",
      "readme/INSTALL.EXE ",
      "scripts/setup.BAT",
      "extras/preview.scr",
      "readme/readme.mkv.exe.",
      "bin/run.sh",
      "lib/libfoo.dll",
      "payload.jar",
    ]) {
      expect(isExecutableFilename(name), name).toBe(true);
    }
  });

  it("allows ordinary media, subtitle, and metadata files", () => {
    for (const name of [
      "readme/readme.mkv",
      "Show.S01E01.2160p.WEB-DL.mkv",
      "Subs/English.srt",
      "Show.S01E01.ass",
      "movie.nfo",
      "poster.jpg",
      "sample.mp4",
      ".hidden",
      "folder.exe/video.mkv",
    ]) {
      expect(isExecutableFilename(name), name).toBe(false);
    }
  });
});

describe("direct grab media tags", () => {
  it("builds and parses the movie/series media tag", () => {
    expect(mediaDownloadTag("movie", 7)).toBe("churn-movie-7");
    expect(mediaDownloadTag("series", 42)).toBe("churn-series-42");
    expect(parseMediaDownloadTag("churn-direct,churn-movie-7")).toEqual({
      kind: "movie",
      arrId: 7,
    });
    expect(parseMediaDownloadTag("churn-direct")).toBeUndefined();
    expect(parseMediaDownloadTag("churn-movie-0")).toBeUndefined();
  });

  it("records what a release covers unless its season folder says it", () => {
    for (const [coverage, tag] of [
      [{ seasonNumbers: [1, 2], episodeNumbers: [] }, "churn-covers-s1+2"],
      [{ seasonNumbers: [2], episodeNumbers: [5, 6] }, "churn-covers-s2-e5+6"],
    ] as const) {
      const copy = { seasonNumbers: [...coverage.seasonNumbers], episodeNumbers: [...coverage.episodeNumbers] };
      expect(coverageTag(copy)).toBe(tag);
      expect(parseCoverageTag(`churn-direct, ${tag}`)).toEqual(copy);
    }
    expect(coverageTag({ seasonNumbers: [1], episodeNumbers: [] })).toBeUndefined();
    expect(coverageTag(undefined)).toBeUndefined();
    expect(parseCoverageTag("churn-direct")).toBeUndefined();
  });

	function download(existing?: string) {
		let tags = existing?.split(",") ?? [];
		let category = "churn-movies";
		const calls: string[] = [];
		const client = {
			getDefaultSavePath: async () => "/downloads/",
			ensureCategory: async (name: string) => { calls.push(name); throw new Error("exists"); },
			getTorrents: async () => tags.length ? [{
				hash: release.infoHash, category, tags: tags.join(","), state: "metaDL", size: 42, save_path:"/downloads/"+category
			}] : [],
			addTorrent: vi.fn(async (input: {tags?: string[]; category?: string}) => {
				calls.push("add");
				category = input.category!;
				tags = [...input.tags!];
				return {added: 1, pending: 0, failed: 0, torrentIds: [release.infoHash]};
      }),
			addTags: vi.fn(async (ids: string[], values: string[]) => {
				if (ids.includes(release.infoHash)) tags.push(...values);
			}),
			removeTags: async (ids: string[], values: string[]) => {
				if (ids.includes(release.infoHash)) tags = tags.filter(t => !values.includes(t));
			},
			deleteRequestTag: async () => {},
		};
		return {client, calls, tags: () => tags};
	}
	const movie = {kind: "movie", arrId: 7, title: "Dune", year: 2021, libraryPath: "/data/media/movies/Dune (2021)"} as const;
	const actor: AuthUser = {id: "user-alex", name: "Alex", isAdmin: false};
	const timing = {monotonic: () => 0, pause: async () => {}};
	it("refuses an existing transfer with a duplicate request ticket",async () => {
		const test = download(), settings = config();
		await grabTorrentDirect(settings, release, movie, {...timing,client:test.client});
		const rows = await test.client.getTorrents();
		const ticket = boundTicket(rows[0]!)!;
		expect(ticket).toBeTruthy();
		const client = {...test.client,getTorrents:async () => [...rows,{...rows[0]!,hash:"d".repeat(40),tags:ticket}]};
		await expect(grabTorrentDirect(settings,release,movie,{...timing,client})).rejects.toThrow();
	});
	it("checks newly disclosed identities before import", async () => {
		const test = download();
		await grabTorrentDirect(config(), release, movie, {...timing, client: test.client});
		const row = {hash: release.infoHash, category: "churn-movies", tags: test.tags().join(","), progress: 1, state: "uploading"};
		expect(awaitsDirectImport(row)).toBe(true);
		expect(awaitsDirectImport({...row, infohash_v1: release.infoHash})).toBe(true);
		expect(awaitsDirectImport({...row, infohash_v1: release.infoHash, infohash_v2: "d".repeat(64)})).toBe(true);
		expect(awaitsDirectImport({...row, infohash_v1: "c".repeat(40)})).toBe(false);
		expect(awaitsDirectImport({...row, infohash_v2: release.infoHash + "d".repeat(24)})).toBe(false);
	});
	it.each([true, false])("does not invalidate permission by adding missing owner or coverage %s", async owner => {
		const test = download();
		const settings = config();
		const series = {kind:"series",arrId:3,title:"Show"} as const;
		const grab=()=>grabTorrentDirect(settings,release,series,{...timing,client:test.client});
		await grab();
		const lock=claim(settings.stateDir)!;
		try { expect((await grab()).alreadyDownloading).toBe(true); } finally { lock.close() }
		const target = owner ? series : {...series, coverage:{seasonNumbers:[1], episodeNumbers:[1]}};
		await expect(grabTorrentDirect(settings, release, target, {client:test.client, ...(owner ? {actor} : {})})).rejects.toMatchObject({code:"download_needs_attention"});
		expect(test.client.addTags).toHaveBeenCalledTimes(2);
	});

  it.each([true, false])("tags the new direct download with its media link and optional owner %s", async owned => {
    const test = download();
    const result = await grabTorrentDirect(config(), release, movie, {...timing, client: test.client, ...(owned ? {actor} : {})});
    expect(result.alreadyDownloading).toBe(false);
		const input = test.client.addTorrent.mock.calls[0]![0];
		expect(input.category).toBe("churn-movies");
		expect(input.tags).toContain("churn-unverified");
		expect(input.tags).not.toContain("churn-import");
		expect(test.tags()).toEqual(["churn-direct","churn-movie-7", ...(owned ? [mediaOwnerTag(actor.id)] : []), expect.stringMatching(/^churn-import-v1-/), "churn-verified-v1"]);
  });

  it("creates churn's category before adding, and adds anyway if that fails", async () => {
    const test = download();
    const result = await grabTorrentDirect(config(), release, {
      kind: "series", arrId: 3, title: "Show", seasonNumber: 1, libraryPath: "/data/media/tv/Show",
    }, {...timing, client: test.client});
    expect(result.savePath).toBe("/downloads/churn-tv");
    expect(test.calls).toEqual(["churn-tv", "add"]);
    expect(test.client.addTorrent.mock.calls[0]![0].category).toBe("churn-tv");
  });

	it("forgets a rejected binding",async()=>{
		const {client}=download("churn-direct,churn-import"),cfg=config();
		const grab=(arrId:number)=>grabTorrentDirect(cfg,release,{...movie,arrId},{...timing,client});
		client.addTags.mockRejectedValueOnce(Error());
		await expect(grab(8)).rejects.toThrow();
		await grab(7);
		const row=(await client.getTorrents())[0]!;
		expect(approved(cfg.stateDir,{...row,tags:row.tags.replace("movie-7","movie-8")})).toBe(false);
	});

	it("binds one legacy owner under concurrent grabs",async()=>{
		const {client}=download("churn-direct,churn-import"), cfg=config();
		const results=await Promise.allSettled([7,8].map(arrId=>
			grabTorrentDirect(cfg,release,{...movie,arrId},{...timing,client,actor:{...actor,id:"u"+arrId}})));
		expect(client.addTags).toHaveBeenCalledTimes(1);
		expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
	});

	it.each(["churn-movie-7,churn-imported",mediaOwnerTag("other"),mediaOwnerTag(actor.id)+",churn-movie-7,churn-imported"])("never binds a dispatched or foreign transfer %s",async tags=>{
		const {client}=download("churn-direct,churn-import,"+tags);
		await expect(grabTorrentDirect(config(),release,movie,{...timing,client,actor})).rejects.toThrow();
		expect(client.addTags).not.toHaveBeenCalled();
	});

	it.each([true,false])("backfills the media tag only (owned %s)",async owned=>{
		const {client}=download("churn-direct,churn-import"+(owned?","+mediaOwnerTag(actor.id):""));
		const cfg=config();
		const result=await grabTorrentDirect(cfg,release,movie,{...timing,client,...(owned?{actor}:{})});
		const row=(await client.getTorrents())[0]!;
		expect(approved(cfg.stateDir,row)).toBe(true);
		expect(approved(cfg.stateDir,{...row,state:"uploading",content_path:row.save_path+"/final.mkv"},true)).toBe(true);
		expect(result.otherOwner).toBeFalsy();
    expect(result.alreadyDownloading).toBe(true);
    expect(client.addTags).toHaveBeenCalledWith([release.infoHash],["churn-movie-7"]);
    expect(client.addTorrent).not.toHaveBeenCalled();
  });

	it("refuses an imported tag without durable permission",async()=>{
		const test=download("churn-direct,churn-imported,churn-movie-7");
		await expect(grabTorrentDirect(config(),release,movie,{...timing,client:test.client})).rejects.toThrow();
	});

	it("refuses malformed initial queue without adding", async()=>{
		const test=download();
		const client={...test.client,getTorrents:async()=>({} as never)};
		await expect(grabTorrentDirect(config(),release,movie,{...timing,client})).rejects.toMatchObject({code:"queue_unavailable"});
		expect(client.addTorrent).not.toHaveBeenCalled();
  });

  it("refuses a blacklisted release without touching qBittorrent", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const blacklist: ReleaseBlacklist = {
      find: () => ({
        infoHash: "abc123",
        title: release.title,
        executable: "setup.exe",
        blockedAt: "2026-01-01T00:00:00Z",
      }),
      record: async () => {
        throw new Error("not used");
      },
      list: () => [],
    };

    await expect(
      grabTorrentDirect(
        config(),
        release,
        {
          kind: "movie",
          arrId: 7,
          title: "Dune",
          year: 2021,
          libraryPath: "/data/media/movies/Dune (2021)",
        },
        { blacklist },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: "release_blocked" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not start the download when the quota rejects it", async () => {
    const test = download();
    const quota: GrabQuota = {
      reserve: vi.fn(async () => { throw new ApiError(409, "disk_share_exceeded", "no"); }),
      release: vi.fn(),
    };
		const size = 11 * 1024 ** 3;
		await expect(grabTorrentDirect(config(), {...release, size}, movie, {actor, quota, client: test.client}))
			.rejects.toMatchObject({statusCode: 409, code: "disk_share_exceeded"});
		expect(quota.reserve).toHaveBeenCalledWith(actor, size, expect.stringMatching(/^churn-request-/));
		expect(test.client.addTorrent).not.toHaveBeenCalled();
		expect(quota.release).not.toHaveBeenCalled();
  });
});

describe("direct download category migration", () => {
  function fakeClient() {
    const calls: string[] = [];
    return {
      calls,
      ensureCategory: vi.fn(async (category: string) => {
        calls.push(`ensure ${category}`);
      }),
      setCategory: vi.fn(async (hashes: string[], category: string) => {
        calls.push(`set ${category} ${hashes.join("|")}`);
      }),
    };
  }

  it("moves only churn's own downloads off the arr categories", async () => {
    const client = fakeClient();
    const moved = await migrateDirectDownloadCategories(client, [
      { hash: "AAA", category: "tv", tags: "churn-direct,churn-series-3" },
      { hash: "bbb", category: "movies", tags: "churn-direct" },
      { hash: "ccc", category: "tv", tags: "churn-direct" },
      // Sonarr's own download: must stay where Sonarr can import it.
      { hash: "ddd", category: "tv", tags: "" },
      // Already moved, or filed somewhere else by hand.
      { hash: "eee", category: DIRECT_TV_CATEGORY, tags: "churn-direct" },
      { hash: "fff", category: "anime", tags: "churn-direct" },
      { category: "tv", tags: "churn-direct" },
    ]);

    expect(moved).toEqual(["aaa", "ccc", "bbb"]);
    expect(client.calls).toEqual([
      `ensure ${DIRECT_TV_CATEGORY}`,
      `set ${DIRECT_TV_CATEGORY} aaa|ccc`,
      `ensure ${DIRECT_MOVIE_CATEGORY}`,
      `set ${DIRECT_MOVIE_CATEGORY} bbb`,
    ]);
  });

  it("does nothing once every direct download is moved", async () => {
    const client = fakeClient();
    const moved = await migrateDirectDownloadCategories(client, [
      { hash: "eee", category: DIRECT_TV_CATEGORY, tags: "churn-direct" },
      { hash: "ddd", category: "movies", tags: "" },
    ]);

    expect(moved).toEqual([]);
    expect(client.calls).toEqual([]);
  });
});
