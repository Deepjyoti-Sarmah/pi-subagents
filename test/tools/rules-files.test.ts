import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type Accepted, type Rejected, runRules, testProjects, writeProject } from "../support/rules.ts";

const clean = { "src/core/a.ts": "export const a = 1;" };
const stray = (name: string, text = "export const b = 1;"): Rejected => [`a stray ${name}`, "unchecked-file", { ...clean, [name]: text }];

const rejected: Rejected[] = [
  stray("src/core/b.js"),
  stray("src/core/b.mjs"),
  stray("src/core/b.cjs"),
  stray("src/core/b.jsx"),
  stray("src/core/b.tsx"),
  stray("src/core/b.mts"),
  stray("src/core/b.cts"),
  stray("src/core/b.d.ts", "export declare const b: number;"),
  stray("test/b.js"),
  stray("tools/b.mjs"),
  stray("scripts/b.ts"),
  stray("lib/b.js"),
  stray("b.ts"),
  stray("b.js"),
  ["source left out by tsconfig's exclude list", "unchecked-file", { ...clean, "src/node_modules/b.ts": "export const b = 1;" }],
];

const accepted: Accepted[] = [
  ["files that are not source", { ...clean, "README.md": "x", "src/core/notes.json": "{}", "docs/probe.mjs": "x", "prototype/a.ts": "const a: any = 1;", ".scratch/a.js": "x", "node_modules/zed/index.js": "x" }],
  ["a project with every source folder", { ...clean, "test/support/h.ts": "export const h = 1;", "tools/t.ts": "export const t = 1;" }],
];

testProjects(rejected, accepted);

test("rejects a link, because the code behind it is not read", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  writeProject(base, clean);
  fs.mkdirSync(path.join(base, "docs"));
  fs.symlinkSync(path.join(base, "docs"), path.join(base, "src/linked"));
  assert.match(runRules([base]).output, /src\/linked:1 \[unchecked-file\]/);
});
