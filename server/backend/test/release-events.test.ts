import { describe, expect, it } from "vitest";

import { createReleaseEventStore } from "../src/release-events.js";

describe("release event store", () => {
  it("returns blocked downloads only for the matching owner tag", () => {
    const store = createReleaseEventStore();
    store.recordBlocked({
      name: "Alice.Movie.2021.1080p",
      executable: "setup.exe",
      ownerTag: "churn-user-aaaaaaaaaaaaaaaa",
    });
    store.recordBlocked({
      name: "Bob.Movie.2021.1080p",
      executable: "install.exe",
      ownerTag: "churn-user-bbbbbbbbbbbbbbbb",
    });

    const alice = store.listBlocked(5, "churn-user-aaaaaaaaaaaaaaaa");
    expect(alice.map((event) => event.name)).toEqual(["Alice.Movie.2021.1080p"]);
    expect(alice[0]).not.toHaveProperty("ownerTag");
  });

  it("returns one with no owner only when asked to", () => {
    const store = createReleaseEventStore();
    store.recordBlocked({ name: "Nobody.Movie", executable: "setup.exe" });
    store.recordBlocked({ name: "Bob.Movie", executable: "setup.exe", ownerTag: "bob" });

    expect(store.listBlocked(5, "alice")).toEqual([]);
    expect(store.listBlocked(5, "alice", true).map((event) => event.name)).toEqual(["Nobody.Movie"]);
  });

  it("stops telling about a blocked download after a day", () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const store = createReleaseEventStore(20, () => now);
    store.recordBlocked({ name: "Movie.2021.1080p", executable: "setup.exe" });
    now += 23 * 60 * 60 * 1000;
    expect(store.listBlocked()).toHaveLength(1);
    now += 60 * 60 * 1000;
    expect(store.listBlocked()).toEqual([]);
  });
});
