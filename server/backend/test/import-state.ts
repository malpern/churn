import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const root=mkdtempSync(path.join(tmpdir(),"churn-import-"));
afterAll(()=>rmSync(root,{recursive:true,force:true}));

export function importState(context?: {onTestFinished(fn:()=>void):void}) {
  const dir = mkdtempSync(path.join(root, "case-"));
  context?.onTestFinished(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}
