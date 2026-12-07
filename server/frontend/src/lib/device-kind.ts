export type DeviceKind = "tv" | "iphone" | "ipad" | "device";

/**
 * What kind of device is pairing, from the name it sent. The iPhone and iPad
 * apps send "Churn on iPhone" or "Churn on iPad"; an Apple TV sends the name it
 * was given in Settings ("Living Room"), so anything else that isn't clearly
 * another device is taken to be a TV.
 */
export function deviceKind(name: string): DeviceKind {
  if (/\biPhone\b/i.test(name)) return "iphone";
  if (/\biPad\b/i.test(name)) return "ipad";
  if (/\b(Mac|MacBook|iMac|Android|Pixel|Galaxy|Phone|Tablet|Browser)\b/i.test(name)) return "device";
  return "tv";
}

/** "TV", "iPhone", "iPad" or "device", for "Pair this …" and "the … shows". */
export function deviceNoun(kind: DeviceKind): string {
  switch (kind) {
    case "tv":
      return "TV";
    case "iphone":
      return "iPhone";
    case "ipad":
      return "iPad";
    case "device":
      return "device";
  }
}
