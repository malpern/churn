import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

export function importState() {
  const dir = mkdtempSync(path.join(tmpdir(), "churn-import-"));
  onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
