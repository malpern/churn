import { describe, expect, it } from "vitest";

import { deviceKind, deviceNoun } from "./device-kind";

describe("device kind", () => {
  it("knows the iPhone and iPad apps by the names they send", () => {
    expect(deviceKind("Churn on iPhone")).toBe("iphone");
    expect(deviceKind("Churn on iPad")).toBe("ipad");
  });

  it("takes an Apple TV's own name to be a TV", () => {
    expect(deviceKind("Living Room")).toBe("tv");
    expect(deviceKind("Apple TV")).toBe("tv");
  });

  it("calls anything else a device", () => {
    expect(deviceKind("Micah's MacBook Air")).toBe("device");
  });

  it("names each kind", () => {
    expect(deviceNoun("tv")).toBe("TV");
    expect(deviceNoun("iphone")).toBe("iPhone");
    expect(deviceNoun("ipad")).toBe("iPad");
    expect(deviceNoun("device")).toBe("device");
  });
});
