/** Run `run` over `items` with at most `limit` promises in flight. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) {
        return;
      }
      results[index] = await run(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Like `mapWithConcurrency`, but ends when `timeUp` does. What failed or was not
 * finished by then is undefined. */
export async function mapUntil<T, R>(
  items: T[],
  limit: number,
  timeUp: (signal: AbortSignal) => Promise<unknown>,
  run: (item: T) => Promise<R>,
): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array(items.length).fill(undefined);
  if (items.length === 0) return results;
  const done = new AbortController();
  try {
    await Promise.race([
      mapWithConcurrency([...items.entries()], limit, async ([index, item]) => {
        if (done.signal.aborted) return;
        const result = await Promise.resolve().then(() => run(item)).catch(() => undefined);
        if (!done.signal.aborted) results[index] = result;
      }),
      timeUp(done.signal).catch(() => {}),
    ]);
  } finally {
    done.abort();
  }
  return results;
}
