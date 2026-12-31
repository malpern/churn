import { expect, it } from "vitest";

import { mapUntil } from "../src/concurrency.js";

it.concurrent("keeps every answer beside ones that throw, reject or never come", async () => {
  let expire = () => {};
  let stopped = false;
  const started: number[] = [];
  const results = await mapUntil([1, 2, 3, 4, 5], 2, signal => new Promise<void>(resolve => {
    signal.addEventListener("abort", () => { stopped = true; });
    expire = resolve;
  }), item => {
    started.push(item);
    if (item === 1) throw new Error("at once");
    if (item === 2) return Promise.reject(new Error("later"));
    if (item === 3) return Promise.resolve("three");
    if (item === 5) setImmediate(expire);
    return new Promise<string>(() => {});
  });
  expect(results).toEqual([undefined, undefined, "three", undefined, undefined]);
  expect(started).toEqual([1, 2, 3, 4, 5]);
  expect(stopped).toBe(true);
});
