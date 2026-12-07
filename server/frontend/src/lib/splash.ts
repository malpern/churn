// The splash in index.html is the first paint. It leaves once the app knows
// who is signed in. The first time this browser opens Churn it stays until
// the letters have risen (like the TV app's intro, which plays once); after
// that it gets out of the way as soon as the app is ready.

const SEEN_KEY = "churn.introSeen";
/** When the letters in index.html have finished rising, from page start. */
const INTRO_MS = 1200;
const REDUCED_INTRO_MS = 700;
const LEAVE_MS = 340;

let dismissed = false;

export function dismissSplash(
  doc: Document = document,
  storage: Pick<Storage, "getItem" | "setItem"> | null = safeStorage(),
  now: () => number = () => performance.now(),
  schedule: (callback: () => void, ms: number) => void = (callback, ms) => {
    window.setTimeout(callback, ms);
  },
) {
  if (dismissed) return;
  const splash = doc.getElementById("churn-splash");
  if (!splash) return;
  dismissed = true;

  const seen = storage?.getItem(SEEN_KEY) === "1";
  try {
    storage?.setItem(SEEN_KEY, "1");
  } catch {
    // Private browsing may refuse; the intro then plays each time.
  }
  const reduced = doc.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const wait = seen ? 0 : Math.max(0, (reduced ? REDUCED_INTRO_MS : INTRO_MS) - now());

  schedule(() => {
    splash.setAttribute("data-leaving", "");
    schedule(() => splash.remove(), LEAVE_MS);
  }, wait);
}

/** For tests: lets dismissSplash run again. */
export function resetSplashForTests() {
  dismissed = false;
}

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
