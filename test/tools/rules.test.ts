import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const RULES = path.join(ROOT, "tools/rules.ts");
const TEST_HEADER = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';

function writeProject(directory: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries({ "package.json": '{"type":"module"}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  }
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(directory, "node_modules"));
  fs.copyFileSync(path.join(ROOT, "tsconfig.json"), path.join(directory, "tsconfig.json"));
}

/** Checks every project in one process and returns the rules each one broke, or ["clean"]. */
function checkProjects(projects: Record<string, string>[]): string[][] {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  try {
    const directories = projects.map((files, index) => {
      const directory = path.join(base, `p${index}`);
      fs.mkdirSync(directory);
      writeProject(directory, files);
      return directory;
    });
    const { stdout, stderr } = spawnSync(process.execPath, [RULES, ...directories], { encoding: "utf8" });
    return directories.map((directory) => {
      const lines = stdout.split("\n").filter((line) => line.startsWith(`${directory}/`) || line.startsWith(`${directory}:`));
      if (lines.length === 1 && lines[0]?.endsWith("rules ok") === true) return ["clean"];
      const broken = new Set(lines.flatMap((line) => /\[([a-z-]+)\]/.exec(line)?.[1] ?? []));
      return broken.size > 0 ? [...broken].sort() : [`no result: ${stderr.slice(0, 300)}`];
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function runRules(directory: string): number | null {
  return spawnSync(process.execPath, [RULES, directory], { encoding: "utf8" }).status;
}

const rejected: [string, string, Record<string, string>][] = [
  ["a written any", "no-any", { "src/core/a.ts": "export const f = (x: any): string => String(x);" }],
  ["an any nested in another type", "no-any", { "src/core/a.ts": "export const f = (x: any[]): number => x.length;" }],
  ["an any leaking from JSON.parse", "no-any", { "src/core/a.ts": 'const x = JSON.parse("1");\nexport const y: number = x;' }],
  ["an any returned under a declared type", "no-any", { "src/core/a.ts": 'export function f(): number { return JSON.parse("1"); }' }],
  ["an any passed as an argument", "no-any", { "src/core/a.ts": 'const f = (n: number) => n;\nexport const y = f(JSON.parse("1"));' }],
  ["an any property read", "no-any", { "src/core/a.ts": 'export const y: string = JSON.parse("{}").name;' }],
  ["a type assertion", "no-assertion", { "src/core/a.ts": "export const f = (x: unknown) => x as string;" }],
  ["a non-null assertion", "no-assertion", { "src/core/a.ts": "export const f = (x: string | null) => x!.length;" }],
  ["a suppression comment", "no-suppression", { "src/core/a.ts": "// @ts-ignore\nexport const a = 1;" }],
  ["a switch missing a member", "exhaustive-switch", { "src/core/a.ts": 'type S = "a" | "b";\nexport function f(s: S): number { switch (s) { case "a": return 1; }\n return 2; }' }],
  ["a default hiding a missing member", "exhaustive-switch", { "src/core/a.ts": 'type S = "a" | "b";\nexport function f(s: S): number { switch (s) { case "a": return 1; default: return 2; } }' }],
  ["core importing an adapter", "layers", { "src/adapters/x/a.ts": "export const a = 1;", "src/core/b.ts": 'import { a } from "../adapters/x/a.ts";\nexport const b = a;' }],
  ["one feature importing another", "layers", { "src/features/x/a.ts": "export const a = 1;", "src/features/y/b.ts": 'import { a } from "../x/a.ts";\nexport const b = a;' }],
  ["core using node I/O", "layers", { "src/core/a.ts": 'import fs from "node:fs";\nexport const a = fs.existsSync("x");' }],
  ["core reading the clock", "layers", { "src/core/a.ts": "export const a = Date.now();" }],
  ["a file outside every layer", "layers", { "src/misc/a.ts": "export const a = 1;" }],
  ["core importing pi", "layers", { "src/core/a.ts": 'import "@earendil-works/pi-coding-agent";\nexport const a = 1;' }],
  ["an import cycle", "cycle", { "src/core/a.ts": 'import { b } from "./b.ts";\nexport const a = () => b;', "src/core/b.ts": 'import { a } from "./a.ts";\nexport const b = () => a;' }],
  ["a third-party runtime import", "dependencies", { "src/core/a.ts": 'import ts from "typescript";\nexport const a = ts.version;' }],
  ["a declared runtime dependency", "dependencies", { "package.json": '{"type":"module","dependencies":{"zod":"4.0.0"}}' }],
  ["a loose development version", "dependencies", { "package.json": '{"type":"module","devDependencies":{"typescript":"^5.0.0"}}' }],
  ["a test without an assertion", "test-asserts", { "test/a.test.ts": `${TEST_HEADER}test("x", () => { assert; });` }],
  ["assert(true)", "tautology", { "test/a.test.ts": `${TEST_HEADER}test("x", () => { assert.ok(true); });` }],
  ["comparing a value with itself", "tautology", { "test/a.test.ts": `${TEST_HEADER}test("x", () => { const v = process.pid; assert.equal(v, v); });` }],
  ["comparing two literals", "tautology", { "test/a.test.ts": `${TEST_HEADER}test("x", () => { assert.equal(1, 1); });` }],
  ["comparing two different literals", "tautology", { "test/a.test.ts": `${TEST_HEADER}test("x", () => { assert.notEqual(1, 2); });` }],
  ["a skipped test", "test-skip", { "test/a.test.ts": `${TEST_HEADER}test.skip("x", () => { assert.equal(process.pid, 1); });` }],
  ["a test skipped by option", "test-skip", { "test/a.test.ts": `${TEST_HEADER}test("x", { skip: true }, () => { assert.equal(process.pid, 1); });` }],
  ["a test importing internals", "test-seam", { "src/core/a.ts": "export const a = 1;", "test/a.test.ts": `${TEST_HEADER}import { a } from "../src/core/a.ts";\ntest("x", () => { assert.equal(a, 1); });` }],
];

const accepted: [string, Record<string, string>][] = [
  ["unknown narrowed before use", { "src/core/a.ts": 'const x: unknown = JSON.parse("1");\nexport const y = typeof x === "number" ? x : 0;' }],
  ["as const and an any-free generic", { "src/core/a.ts": 'export const a = ["x"] as const;\nexport const f = <T>(x: T): T => x;' }],
  ["an exhaustive switch", { "src/core/a.ts": 'type S = "a" | "b";\nexport function f(s: S): number { switch (s) { case "a": return 1; case "b": return 2; } }' }],
  ["a default over an open string", { "src/core/a.ts": 'export function f(s: string): number { switch (s) { case "a": return 1; default: return 2; } }' }],
  ["imports in the allowed direction", { "src/schema/s.ts": 'import { Type } from "typebox";\nexport const s = Type.String();', "src/core/c.ts": 'import { s } from "../schema/s.ts";\nexport const c = s;', "src/adapters/x/a.ts": 'import fs from "node:fs";\nimport { c } from "../../core/c.ts";\nexport const a = [c, fs.constants];', "src/supervisor.ts": 'export { a } from "./adapters/x/a.ts";' }],
  ["a test through the entry point", { "src/supervisor.ts": "export const limit = (): number => 4;", "test/a.test.ts": `${TEST_HEADER}import { limit } from "../src/supervisor.ts";\ntest("x", () => { assert.equal(limit(), 4); });` }],
  ["a qualified type name", { "src/adapters/x/a.ts": 'import fs from "node:fs";\nexport const f = (stats: fs.Stats): number => stats.size;' }],
  ["the words any and as in strings and comments", { "src/core/a.ts": '// any reason, as stated\nexport const a = "x as any";' }],
];

const results = checkProjects([...rejected.map(([, , files]) => files), ...accepted.map(([, files]) => files)]);

for (const [index, [name, rule]] of rejected.entries()) {
  test(`rejects ${name}`, () => {
    assert.deepEqual(results[index], [rule]);
  });
}

for (const [index, [name]] of accepted.entries()) {
  test(`accepts ${name}`, () => {
    assert.deepEqual(results[rejected.length + index], ["clean"]);
  });
}

test("the exit code tells a script whether the rules hold", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [clean, broken] = [path.join(base, "clean"), path.join(base, "broken")];
  fs.mkdirSync(clean);
  fs.mkdirSync(broken);
  writeProject(clean, { "src/core/a.ts": "export const a = 1;" });
  writeProject(broken, { "src/core/a.ts": "export const f = (x: any): string => String(x);" });
  assert.equal(runRules(clean), 0);
  assert.equal(runRules(broken), 1);
});
