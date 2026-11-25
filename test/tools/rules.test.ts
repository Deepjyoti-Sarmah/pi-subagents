import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { type Accepted, type Rejected, runRules, TEST_HEADER, testProjects, writeProject } from "../support/rules.ts";

const rejected: Rejected[] = [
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

const accepted: Accepted[] = [
  ["unknown narrowed before use", { "src/core/a.ts": 'const x: unknown = JSON.parse("1");\nexport const y = typeof x === "number" ? x : 0;' }],
  ["as const and an any-free generic", { "src/core/a.ts": 'export const a = ["x"] as const;\nexport const f = <T>(x: T): T => x;' }],
  ["an exhaustive switch", { "src/core/a.ts": 'type S = "a" | "b";\nexport function f(s: S): number { switch (s) { case "a": return 1; case "b": return 2; } }' }],
  ["a default over an open string", { "src/core/a.ts": 'export function f(s: string): number { switch (s) { case "a": return 1; default: return 2; } }' }],
  ["imports in the allowed direction", { "src/schema/s.ts": 'import { Type } from "typebox";\nexport const s = Type.String();', "src/core/c.ts": 'import { s } from "../schema/s.ts";\nexport const c = s;', "src/adapters/x/a.ts": 'import fs from "node:fs";\nimport { c } from "../../core/c.ts";\nexport const a = [c, fs.constants];', "src/supervisor.ts": 'export { a } from "./adapters/x/a.ts";' }],
  ["a test through the entry point", { "src/supervisor.ts": "export const limit = (): number => 4;", "test/a.test.ts": `${TEST_HEADER}import { limit } from "../src/supervisor.ts";\ntest("x", () => { assert.equal(limit(), 4); });` }],
  ["a qualified type name", { "src/adapters/x/a.ts": 'import fs from "node:fs";\nexport const f = (stats: fs.Stats): number => stats.size;' }],
  ["the words any and as in strings and comments", { "src/core/a.ts": '// any reason, as stated\nexport const a = "x as any";' }],
];

testProjects(rejected, accepted);

test("the exit code tells a script whether the rules hold", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [clean, broken] = [path.join(base, "clean"), path.join(base, "broken")];
  fs.mkdirSync(clean);
  fs.mkdirSync(broken);
  writeProject(clean, { "src/core/a.ts": "export const a = 1;" });
  writeProject(broken, { "src/core/a.ts": "export const f = (x: any): string => String(x);" });
  assert.equal(runRules([clean]).status, 0);
  const result = runRules([broken]);
  assert.equal(result.status, 1);
  assert.match(result.output, /src\/core\/a\.ts:1 \[no-any\]/);
});

test("without arguments the tool checks its own repository, whatever the working directory", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const broken = path.join(base, "broken");
  fs.mkdirSync(broken);
  writeProject(broken, { "src/core/a.ts": "export const f = (x: any): string => String(x);", "elsewhere/package.json": "{}" });
  const tools = path.resolve(import.meta.dirname, "../../tools");
  fs.cpSync(tools, path.join(broken, "tools"), { recursive: true });
  for (const cwd of [broken, path.join(broken, "elsewhere"), base]) {
    const result = runRules([], cwd, path.join(broken, "tools/rules.ts"));
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /src\/core\/a\.ts:1 \[no-any\]/);
  }
});

test("the working directory does not change the result for a named project", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [project, empty] = [path.join(base, "project"), path.join(base, "empty")];
  fs.mkdirSync(project);
  fs.mkdirSync(empty);
  writeProject(project, { "src/adapters/x/a.ts": "export const p: NodeJS.Platform = process.platform;\nexport const n: number = process.pid;" });
  for (const cwd of [project, empty, "/"]) assert.equal(runRules([project], cwd).status, 0, cwd);
  writeProject(empty, { "src/adapters/x/a.ts": "export const y: number = process.env.HOME === undefined ? JSON.parse(\"1\") : 1;" });
  for (const cwd of [project, empty, "/"]) {
    const result = runRules([empty], cwd);
    assert.equal(result.status, 1, cwd);
    assert.match(result.output, /src\/adapters\/x\/a\.ts:1 \[no-any\]/);
  }
});

test("a test that asserts nothing and a suite that has no test are each called what they are", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  writeProject(base, { "test/a.test.ts": 'import { describe, test } from "node:test";\ntest("x", () => undefined);\ndescribe("d", () => undefined);' });
  const { output } = runRules([base]);
  assert.match(output, /a\.test\.ts:2.*this test asserts nothing/);
  assert.match(output, /a\.test\.ts:3.*this suite has no test/);
});

test("a project reached through a link is checked", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [real, link] = [path.join(base, "real"), path.join(base, "link")];
  fs.mkdirSync(real);
  writeProject(real, { "src/core/a.ts": "export const a = 1;" });
  fs.symlinkSync(real, link);
  assert.deepEqual(runRules([link]), { status: 0, output: `${link}: rules ok\n` });
});

test("an any in a property is reported once, for its value and not for its name", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  writeProject(base, { "src/adapters/x/a.ts": 'export const a = { m: JSON.parse("1") };' });
  const { output } = runRules([base]);
  assert.equal(output.match(/\[no-any\]/g)?.length, 1, output);
});
