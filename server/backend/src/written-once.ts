/** Long enough for every page that is waiting to hear, short enough that trying again is soon possible. */
const LATELY_MS = 60_000;
/** Articles grow, but not by the hour. */
const UNSOURCED_FOR_MS = 24 * 60 * 60 * 1000;
const MOST_LATELY = 200;

/**
 * Something Claude writes when someone asks, which whoever is looking can
 * follow while it is written. Writing goes on when nobody is.
 */
export interface WrittenOnce<Key, Now extends { state: string }> {
  /** Everything, what is written so far, or why there is nothing. Costs nothing. */
  now(key: Key): Now | { state: "ready" };
  writing(key: Key): boolean;
  /** What is written so far. */
  show(key: Key, part: Now): void;
  /** Starts writing unless that is done or under way, or there is known to be nothing to write from. */
  start(key: Key, write: () => Promise<Now>): void;
}

export function createWrittenOnce<Key, Now extends { state: string }>(options: {
  /** What was finished before. */
  kept: (key: Key) => Now | undefined;
  /** To show before the first piece is written. */
  begun: Now;
  failed: Now;
}): WrittenOnce<Key, Now> {
  const { kept, begun, failed } = options;
  const writing = new Map<Key, Now>();
  /** What came of asking when there is nothing to keep, for everyone looking just then. */
  const lately = new Map<Key, { now: Now; until: number }>();
  const recent = (key: Key) => {
    const found = lately.get(key);
    return found && found.until > Date.now() ? found.now : undefined;
  };

  return {
    now: (key) => kept(key) ?? writing.get(key) ?? recent(key) ?? { state: "ready" },
    writing: (key) => writing.has(key),
    show(key, part) {
      if (writing.has(key)) writing.set(key, part);
    },
    start(key, write) {
      if (kept(key) || writing.has(key) || recent(key)?.state === "unsourced") return;
      writing.set(key, begun);
      void write().catch(() => failed).then((now) => {
        lately.set(key, { now, until: Date.now() + (now.state === "unsourced" ? UNSOURCED_FOR_MS : LATELY_MS) });
        if (lately.size > MOST_LATELY) lately.delete(lately.keys().next().value!);
        writing.delete(key);
      });
    },
  };
}
