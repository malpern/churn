import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  blockedReleaseMessage,
  createReleaseBlacklistStore,
  RELEASE_BLACKLIST_FILENAME,
} from "../src/release-blacklist.js";

const FAKE = "5294a".repeat(8);
const GOOD = "b".repeat(40);

let root: string;

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("release blacklist", () => {
  it("persists rejected releases and matches them by hash or long title", async () => {
    root = await mkdtemp(path.join(tmpdir(), "churn-blacklist-"));
    const first = createReleaseBlacklistStore({ stateDir: root });
    const entry = await first.record({
      hash: FAKE.toUpperCase(),
      name: "Dune.2021.2160p.WEB-DL.exe-release",
      executable: "Dune.2021.2160p.WEB-DL.exe-release/setup.exe",
    });

    expect(entry.infoHash).toBe(FAKE);
    expect(entry.title).toBe("Dune.2021.2160p.WEB-DL.exe-release");
    expect(entry.executable).toBe(
      "Dune.2021.2160p.WEB-DL.exe-release/setup.exe",
    );
    expect(blockedReleaseMessage(entry)).toContain("setup.exe");
    expect(blockedReleaseMessage(entry)).toContain("malware");

    // Duplicate reports of the same torrent reuse the first entry.
    const duplicate = await first.record({
      hash: FAKE,
      name: "Dune.2021.2160p.WEB-DL.exe-release",
      executable: "other.exe",
    });
    expect(duplicate.executable).toBe(entry.executable);
    expect(first.list()).toHaveLength(1);

    const file = path.join(root, RELEASE_BLACKLIST_FILENAME);
    const mode = (await stat(file)).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      version: 1,
      entries: [entry],
    });

    const reloaded = createReleaseBlacklistStore({ stateDir: root });
    expect(reloaded.find({ infoHash: `urn:btih:${FAKE}` })?.title).toBe(entry.title);
    expect(reloaded.find({ title: "dune 2021 2160p web dl exe release" })?.infoHash).toBe(
      FAKE,
    );
    // Short titles are too ambiguous to match by name alone.
    expect(reloaded.find({ title: "dune" })).toBeUndefined();
  });

  it("doesn't refuse a good copy for sharing a fake's name, or a film for sharing its format", async () => {
    root = await mkdtemp(path.join(tmpdir(), "churn-blacklist-"));
    const store = createReleaseBlacklistStore({ stateDir: root });
    const name = "Дюна (2021) WEB-DL 1080p x264";
    await store.record({ hash: FAKE, name, executable: "setup.exe" });

    expect(store.find({ infoHash: GOOD, title: name })).toBeUndefined();
    expect(store.find({ title: name })?.infoHash).toBe(FAKE);
    expect(store.find({ title: "Матрица (2021) WEB-DL 1080p x264" })).toBeUndefined();

    // A second fake under the same name is remembered too.
    await store.record({ hash: GOOD, name, executable: "setup.exe" });
    expect(store.find({ infoHash: GOOD })).toBeDefined();
  });

  it("finds a v1+v2 torrent by either hash, also after a restart", async () => {
    root = await mkdtemp(path.join(tmpdir(), "churn-blacklist-"));
    const v2 = "c".repeat(64);
    await createReleaseBlacklistStore({ stateDir: root }).record({
      hash: v2.slice(0, 40),
      hashes: [v2.slice(0, 40), FAKE, v2],
      name: "Short",
      executable: "setup.exe",
    });
    const store = createReleaseBlacklistStore({ stateDir: root });
    expect(store.find({ infoHash: FAKE })).toBeDefined();
    expect(store.find({ magnetUrl: `magnet:?xt=urn:btmh:1220${v2}` })).toBeDefined();
    expect(store.find({ infoHash: GOOD })).toBeUndefined();
  });

  it("still refuses by name what an older version blocked", async () => {
    root = await mkdtemp(path.join(tmpdir(), "churn-blacklist-"));
    // It saved one hash, which may not be the one a listing gives.
    const old = {
      infoHash: "c".repeat(40),
      titleKey: "dune20212160pwebdlx265group",
      title: "Dune.2021.2160p.WEB-DL.x265-GROUP",
      executable: "setup.exe",
      blockedAt: "2026-12-31T00:00:00.000Z",
    };
    await writeFile(path.join(root, RELEASE_BLACKLIST_FILENAME), JSON.stringify({ version: 1, entries: [old] }));
    const store = createReleaseBlacklistStore({ stateDir: root });
    expect(store.find({ infoHash: FAKE, title: old.title })).toMatchObject(old);

    // A new fake under that name is saved by its own hash.
    await store.record({ hash: GOOD, name: old.title, executable: "setup.exe" });
    expect(store.find({ infoHash: GOOD, title: "Another name" })).toBeDefined();
    // The old one, caught again, gains the hash it lacked.
    await store.record({ hash: old.infoHash, hashes: [FAKE], name: "Renamed", executable: "setup.exe" });
    expect(store.find({ infoHash: FAKE, title: "Another name" })).toBeDefined();
    expect(store.list()).toHaveLength(2);
    expect(store.find({ title: old.title })).toBeDefined();
  });

  it("reads a listing's hash however it is written", async () => {
    root = await mkdtemp(path.join(tmpdir(), "churn-blacklist-"));
    const store = createReleaseBlacklistStore({ stateDir: root });
    const name = "Dune.2021.2160p.WEB-DL.x265-GROUP";
    await store.record({ hash: FAKE, name, executable: "setup.exe" });

    // The same 20 bytes in base32, and the hash only inside a magnet link.
    expect(store.find({ infoHash: "K".repeat(32), title: name })).toBeDefined();
    for (const field of ["magnetUrl", "downloadUrl", "guid"]) {
      expect(store.find({ [field]: `magnet:?xt=urn:btih:${FAKE}`, title: "Another name" })).toBeDefined();
      expect(store.find({ [field]: `magnet:?xt=urn:btih:${GOOD}`, title: name })).toBeUndefined();
    }
    expect(store.find({ downloadUrl: "https://indexer.test/1.torrent", title: name })).toBeDefined();

    // qBittorrent shortens a v2 hash.
    const v2 = "c".repeat(64);
    await store.record({ hash: v2.slice(0, 40), name: "Short", executable: "setup.exe" });
    expect(store.find({ magnetUrl: `magnet:?xt=urn:btmh:1220${v2}` })).toBeDefined();
  });
});
