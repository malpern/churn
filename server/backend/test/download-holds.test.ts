import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { downloadHolds } from "../src/download-holds.js";

for (const operation of ["release", "observe"]) {
  it.concurrent("invalidates stale usage after " + operation, ({ onTestFinished }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "quota-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const a = downloadHolds(dir);
    const ticket = randomUUID();
    const owner = "user";
    const add = (id: string) => a.reserve(owner, id, 42, a.revision(owner), () => {});
    expect(add(ticket)).toBe(true);
    const b = downloadHolds(dir);
    const stale = b.revision(owner);
    b.reserve("other", randomUUID(), 1, b.revision("other"), () => {});
    b.drop("other", ticket);
    expect(b.revision(owner)).toBe(stale);
    expect(() => b.reserve(owner, randomUUID(), 8, stale, held => {
      expect(held).toBe(42);
      throw new Error("over limit");
    })).toThrow("over limit");
    if (operation === "release") a.drop(owner, ticket);
    else a.observe((id, user) => id === ticket && user === owner);
    expect(b.reserve(owner, randomUUID(), 8, stale, () => {})).toBe(false);
    a.drop(owner, ticket);
    expect(b.reserve(owner, randomUUID(), 8, b.revision(owner), held => expect(held).toBe(0))).toBe(true);
  });
}
