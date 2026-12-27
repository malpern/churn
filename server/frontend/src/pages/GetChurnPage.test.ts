import { describe, expect, it } from "vitest";

import { appleScreen, connectLink, parseGetChurn } from "./GetChurnPage";

describe("the page that gets the app", () => {
  it("reads the pass from the address, and still works without one", () => {
    expect(parseGetChurn("#/get?pass=a-b_c")).toEqual({ pass: "a-b_c", name: "" });
    expect(parseGetChurn("#/get")).toEqual({ pass: "", name: "" });
    expect(parseGetChurn("#/get?pass=x&for=Sam%20%26%20Co")).toEqual({ pass: "x", name: "Sam & Co" });
    expect(parseGetChurn("#/pair?pass=x")).toBeNull();
    expect(parseGetChurn("")).toBeNull();
  });

  it("hands the app this Churn's address and the pass", () => {
    const link = new URL(connectLink("http://mini.local:4000", "a-b_c"));
    expect(link.protocol).toBe("churn:");
    expect(link.host).toBe("connect");
    expect(link.searchParams.get("server")).toBe("http://mini.local:4000");
    expect(link.searchParams.get("pass")).toBe("a-b_c");
    expect(connectLink("http://mini.local:4000", "")).not.toContain("pass");
  });

  it("knows an iPad from a Mac, though both say Macintosh", () => {
    expect(appleScreen("Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X)", 5)).toBe("iPhone");
    expect(appleScreen("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5)).toBe("iPad");
    expect(appleScreen("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0)).toBeNull();
    expect(appleScreen("Mozilla/5.0 (Linux; Android 15)", 5)).toBeNull();
  });
});
