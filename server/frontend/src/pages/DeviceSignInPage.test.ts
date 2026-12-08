import { describe, expect, it } from "vitest";

import { parseDeviceSignIn } from "./DeviceSignInPage";

describe("the device sign-in address", () => {
  it("carries the code and the device's poll token", () => {
    expect(parseDeviceSignIn("#/sign-in-device?code=ABC123&token=p%2Fll%2B1")).toEqual({
      code: "ABC123",
      token: "p/ll+1",
    });
    expect(parseDeviceSignIn("#sign-in-device?code=ABC123&token=t")).toEqual({ code: "ABC123", token: "t" });
  });

  it("is something else without both, or on another page", () => {
    expect(parseDeviceSignIn("#/sign-in-device?code=ABC123")).toBeNull();
    expect(parseDeviceSignIn("#/sign-in-device?token=t")).toBeNull();
    expect(parseDeviceSignIn("#/sign-in-device?code=%20&token=t")).toBeNull();
    expect(parseDeviceSignIn("#/pair?code=ABC123&token=t")).toBeNull();
    expect(parseDeviceSignIn("")).toBeNull();
  });
});
