import { createServer } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { refusedAdd } from "../src/direct-grab.js";
import { UpstreamError } from "../src/errors.js";
import { fetchWithTimeout } from "../src/http.js";
import { createQbittorrentClient } from "../src/upstream/qbittorrent.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("qBittorrent client", () => {
  it("reads the torrent list with a Bearer key", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/info");
      expect(init?.headers).toMatchObject({
        accept: "application/json",
        authorization: "Bearer qbt_test-key",
      });
      return new Response(JSON.stringify([{ hash: "abc", progress: 0.5 }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(client.getTorrents()).resolves.toEqual([{ hash: "abc", progress: 0.5 }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reads all-time transfer totals and free space from sync maindata", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/sync/maindata");
      expect(init?.headers).toMatchObject({
        accept: "application/json",
        authorization: "Bearer qbt_test-key",
      });
      return new Response(
        JSON.stringify({
          server_state: {
            alltime_dl: 1024,
            alltime_ul: 256,
            free_space_on_disk: 4096,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(client.getMainData()).resolves.toEqual({
      server_state: {
        alltime_dl: 1024,
        alltime_ul: 256,
        free_space_on_disk: 4096,
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("lists the files inside a torrent", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe(
        "http://qbittorrent.test:8080/api/v2/torrents/files?hash=abc123",
      );
      expect(init?.headers).toMatchObject({
        authorization: "Bearer qbt_test-key",
      });
      return new Response(
        JSON.stringify([
          { name: "Avengers.Doomsday.2026.1080p.WEB.h264-GRACE.exe", size: 1201588661 },
          { name: "readme/readme.mkv", size: 1512130267 },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(client.getTorrentFiles("urn:btih:ABC123")).resolves.toEqual([
      { name: "Avengers.Doomsday.2026.1080p.WEB.h264-GRACE.exe", size: 1201588661 },
      { name: "readme/readme.mkv", size: 1512130267 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("removes a duplicate torrent without deleting its files", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/delete");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        authorization: "Bearer qbt_test-key",
        "content-type": "application/x-www-form-urlencoded",
      });
      expect(String(init?.body)).toBe("hashes=44dbb26758b4ed17be93003f86c03461afbe2d8c&deleteFiles=false");
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(
      client.removeTorrent("urn:btih:44DBB26758B4ED17BE93003F86C03461AFBE2D8C"),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("creates a category, treating an existing one as done", async () => {
    const bodies: string[] = [];
    const statuses = [200, 409, 500];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/createCategory");
        bodies.push(String(init?.body));
        return new Response(null, { status: statuses.shift() });
      }),
    );
    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(client.ensureCategory("churn-tv")).resolves.toBeUndefined();
    await expect(client.ensureCategory("churn-tv")).resolves.toBeUndefined();
    await expect(client.ensureCategory("churn-tv")).rejects.toBeInstanceOf(UpstreamError);
    expect(bodies[0]).toBe("category=churn-tv&savePath=");
  });

  it("moves torrents to a category by hash", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/setCategory");
      expect(String(init?.body)).toBe("hashes=aaa%7Cbbb&category=churn-movies");
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await client.setCategory(["urn:btih:AAA", "bbb", " "], "churn-movies");
    await client.setCategory([], "churn-movies");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("adds a torrent with the direct-download layout", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/add");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        authorization: "Bearer qbt_test-key",
        "content-type": "application/x-www-form-urlencoded",
      });
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("urls")).toBe("magnet:?xt=urn:btih:abc123");
      expect(body.get("savepath")).toBe("/data/media/tv/Example Show (2024)/Season 1");
      expect(body.get("category")).toBe("tv");
      expect(body.get("tags")).toBe("churn-direct");
      expect(body.get("contentLayout")).toBe("NoSubfolder");
      expect(body.get("autoTMM")).toBe("false");
      expect(body.get("paused")).toBe("false");
      return new Response("Ok.", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(
      client.addTorrent({
        url: "magnet:?xt=urn:btih:abc123",
        savePath: "/data/media/tv/Example Show (2024)/Season 1",
        category: "tv",
        tags: ["churn-direct"],
        contentLayout: "NoSubfolder",
      }),
    ).resolves.toEqual({ added: 1, pending: 0, failed: 0, torrentIds: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts the qBittorrent 5.2 JSON add response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            success_count: 1,
            failure_count: 0,
            pending_count: 0,
            added_torrent_ids: ["a".repeat(40)],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(
      client.addTorrent({
        url: "https://prowlarr.test/1/download?link=abc",
        savePath: "/data/media/movies/Example Movie (2022)",
        category: "movies",
        contentLayout: "NoSubfolder",
      }),
    ).resolves.toEqual({ added: 1, pending: 0, failed: 0, torrentIds: ["a".repeat(40)] });
  });

  it("reports a rejected add response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Fails.", { status: 200 })),
    );

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(
      client.addTorrent({ url: "magnet:?xt=urn:btih:abc", savePath: "/data/media/tv" }),
    ).rejects.toMatchObject({
      service: "qbittorrent",
      kind: "http",
      message: "qBittorrent rejected that torrent",
    });
  });

  it("fails as unauthorized without a key and does not call upstream", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient({ url: "http://qbittorrent.test:8080" }, 500);

    await expect(client.getTorrents()).rejects.toMatchObject({
      service: "qbittorrent",
      kind: "unauthorized",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps a rejected key to an unauthorized upstream error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Forbidden", { status: 403 })),
    );

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_bad" },
      500,
    );

    await expect(client.getTorrents()).rejects.toBeInstanceOf(UpstreamError);
    await expect(client.getTorrents()).rejects.toMatchObject({ kind: "unauthorized" });
  });
  it("adds a media tag to an existing torrent", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toBe("http://qbittorrent.test:8080/api/v2/torrents/addTags");
      expect(init?.method).toBe("POST");
      expect(init?.headers).toMatchObject({
        authorization: "Bearer qbt_test-key",
        "content-type": "application/x-www-form-urlencoded",
      });
      const body = new URLSearchParams(String(init?.body));
      expect(body.get("hashes")).toBe("abc123|def456");
      expect(body.get("tags")).toBe("churn-movie-7");
      return new Response(null, { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createQbittorrentClient(
      { url: "http://qbittorrent.test:8080", apiKey: "qbt_test-key" },
      500,
    );

    await expect(
      client.addTags(["urn:btih:ABC123", "def456"], ["churn-movie-7"]),
    ).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([200, 403])("limits ticket cleanup and checks status %i", async status => {
    const tag = "churn-request-" + crypto.randomUUID();
    const send = vi.fn(async () => new Response("", { status }));
    const client = createQbittorrentClient({ url: "http://q.test", apiKey: "fixture" }, 5000, send);
    await expect(client.deleteRequestTag("churn-direct")).rejects.toThrow();
    await expect(client.deleteRequestTag("churn-request-" + "-".repeat(36))).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    const cleanup = client.deleteRequestTag(tag);
    if (status === 403) await expect(cleanup).rejects.toBeInstanceOf(UpstreamError);
    else await cleanup;
    expect(send).toHaveBeenCalledWith("qbittorrent", "http://q.test/api/v2/torrents/deleteTags",
      expect.objectContaining({ method: "POST", body: "tags=" + tag }), 1000);
  });

  it.each([
    { failure_count: 1 }, { pending_count: 1 }, { success_count: 2 },
    { success_count: 0, added_torrent_ids: ["abc"] }, { added_torrent_ids: ["abc", "def"] },
    { added_torrent_ids: ["garbage"] }, { added_torrent_ids: ["0".repeat(40)] },
    { failure_count: null }, { failure_count: "1" }, { failure_count: 0.5 },
    { added_torrent_ids: [null] }, { added_torrent_ids: "hash" }, { added_torrent_ids: [" "] },
  ])("treats malformed add results as unconfirmed %j", async fields => {
    const client = createQbittorrentClient({ url: "http://q.test", apiKey: "fixture" }, 500,
      async () => Response.json({ success_count: 1, ...fields }));
    await expect(client.addTorrent({ url: "http://q.test/file", savePath: "/data" }))
      .rejects.toMatchObject({ kind: "invalid_response" });
  });

  it.each([undefined, 230])("uses the confirmation timeout %s", async timeout => {
    const seen: number[] = [];
    const client = createQbittorrentClient({ url: "http://q.test", apiKey: "fixture" }, 500,
      async (_, _url, _init, ms) => { seen.push(ms); return new Response(""); },
      async <T>(_service: string, _url: string, options: { timeoutMs: number }) => {
        seen.push(options.timeoutMs);
        return [] as T;
      });
    await client.getTorrents(timeout);
    await client.addTags(["abc"], ["test"], timeout);
    await client.removeTags(["abc"], ["test"], timeout);
    expect(seen).toEqual(Array(3).fill(timeout ?? 500));
  });

  it.each([
    [{ success_count: 1, added_torrent_ids: ["B".repeat(64)] }, { added: 1, pending: 0 }],
    [{ success_count: 0, pending_count: 1, added_torrent_ids: ["c".repeat(40)] }, { added: 0, pending: 1 }],
  ])("accepts a valid single add %j", async (reply, counts) => {
    const client = createQbittorrentClient({ url: "http://q.test", apiKey: "fixture" }, 500,
      async () => Response.json(reply));
    await expect(client.addTorrent({ url: "http://q.test/file", savePath: "/data" }))
      .resolves.toEqual({ ...counts, failed: 0, torrentIds: reply.added_torrent_ids });
  });

  // Real sockets: the deadline has to cover a body that stalls after its headers.
  it.each([
    [200, { name: "TimeoutError" }],
    [500, { name: "UpstreamError", status: 500 }],
  ])("ends ticket cleanup when a %i body stalls", async (status, failure) => {
    const server = createServer((_request, response) => {
      response.writeHead(status, { "content-type": "text/plain" });
      response.write("partial");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    let fallback: NodeJS.Timeout | undefined;
    try {
      const { port } = server.address() as { port: number };
      let headers: number | undefined;
      const client = createQbittorrentClient({ url: `http://127.0.0.1:${port}`, apiKey: "fixture" }, 5_000,
        async (...request) => {
          const response = await fetchWithTimeout(...request);
          headers = response.status;
          return response;
        });
      const cleanup = client.deleteRequestTag("churn-request-" + crypto.randomUUID())
        .then(() => { throw new Error("cleanup finished"); }, error => ({ error, headers }));
      const stalled = new Promise(resolve => { fallback = setTimeout(resolve, 4_000, "stalled"); });
      // The headers had arrived, so the deadline ended the body and nothing earlier.
      await expect(Promise.race([cleanup, stalled])).resolves.toMatchObject({ error: failure, headers: status });
    } finally {
      clearTimeout(fallback);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("follows no redirect after an add, which may have been accepted", async () => {
    const paths: (string | undefined)[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url);
      // Port 1 refuses connections, which would look as if nothing was sent.
      response.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as { port: number };
      const client = createQbittorrentClient({ url: `http://127.0.0.1:${port}`, apiKey: "qbt_test-key" }, 5_000);
      const error = await client.addTorrent({ url: "magnet:?x", savePath: "/data" }).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ kind: "http", status: 302 });
      expect(refusedAdd(error)).toBe(false);
      expect(paths).toEqual(["/api/v2/torrents/add"]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
