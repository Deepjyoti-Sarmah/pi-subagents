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
  stray("src/core/b.node"),
  stray("src/core/b.wasm"),
  stray("src/core/b"),
  stray("src/core/.b"),
  stray("src/core/.b.js"),
  stray("src/core/.b.ts"),
  stray("src/core/.hidden/b.js"),
  stray("src/core/.hidden/b.ts"),
  stray("src/.hidden/node_modules/b.js"),
  stray("test/.b/c.mjs"),
  stray("tools/b"),
  stray("b.node"),
  stray(".b.js"),
  stray("test/b.js"),
  stray("tools/b.mjs"),
  stray("scripts/b.ts"),
  stray("lib/b.js"),
  stray("b.ts"),
  stray("b.js"),
  ["an optional dependency", "dependencies", { ...clean, "package.json": '{"optionalDependencies":{"x":"1.2.3"}}' }],
  ["a runtime dependency", "dependencies", { ...clean, "package.json": '{"dependencies":{"x":"1.2.3"}}' }],
  ...["^1.2.3", "1.2.3-beta", "1.2.3 || 4", "1.2", "latest"].map((version): Rejected => [`the version ${version}`, "dependencies", { ...clean, "package.json": JSON.stringify({ devDependencies: { x: version } }) }]),
  ["dependencies that are a list", "dependencies", { ...clean, "package.json": '{"devDependencies":[]}' }],
  ["source left out by tsconfig's exclude list", "unchecked-file", { ...clean, "src/node_modules/b.ts": "export const b = 1;" }],
];

const accepted: Accepted[] = [
  ["files that are not source", { ...clean, "README.md": "x", "src/core/notes.json": "{}", "docs/probe.mjs": "x", "prototype/a.ts": "const a: any = 1;", ".scratch/a.js": "x", LICENSE: "x", ".gitignore": "x", "src/core/notes.txt": "x", "docs/.a/b": "x", "node_modules/zed/index.js": "x" }],
  ["an exact version", { ...clean, "package.json": '{"devDependencies":{"x":"1.2.3"}}' }],
  ["a project with every source folder", { ...clean, "test/support/h.ts": "export const h = 1;", "tools/t.ts": "export const t = 1;" }],
  ["a file whose name only contains .mts", { "src/core/a.mts.ts": "export const a = 1;" }],
  ["prototype code that a tool uses, which is not checked", { ...clean, "tools/a.ts": 'import { p } from "../prototype/src/p.ts";\nexport const a = p;', "prototype/src/p.ts": "export const p = JSON.parse(\"1\") as number;" }],
];

testProjects(rejected, accepted);

test("rejects a link, because the code behind it is not read", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  writeProject(base, clean);
  fs.mkdirSync(path.join(base, "docs"));
  fs.symlinkSync(path.join(base, "docs"), path.join(base, "src/linked"));
  fs.symlinkSync(path.join(base, "docs"), path.join(base, "data.d"));
  assert.match(runRules([base]).output, /src\/linked:1 \[unchecked-file\]/);
  assert.match(runRules([base]).output, /data\.d:1 \[unchecked-file\]/);
});

test("a directory that is not a project is refused, and the other directories are still checked", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const good = path.join(base, "good");
  fs.mkdirSync(good);
  writeProject(good, clean);
  const broken = ["package.json", "tsconfig.json"].flatMap((file) => ["missing", "malformed"].map((fault): [string, string, string] => [path.join(base, `${fault}-${file}`), file, fault]));
  for (const [directory, file, fault] of broken) {
    fs.mkdirSync(directory);
    writeProject(directory, clean);
    if (fault === "missing") fs.rmSync(path.join(directory, file));
    else fs.writeFileSync(path.join(directory, file), "{");
  }
  const absent = path.join(base, "absent");
  const result = runRules([...broken.map(([directory]) => directory), absent, good]);
  assert.equal(result.status, 1);
  for (const [directory, file, fault] of broken) assert.ok(result.output.includes(`refused: ${directory}: ${file} is ${fault}`), result.output);
  assert.ok(result.output.includes(`refused: ${absent}: no such directory`), result.output);
  assert.ok(result.output.includes(`${good}: rules ok`), result.output);
  assert.doesNotMatch(result.output, /^ +at /m);
});
