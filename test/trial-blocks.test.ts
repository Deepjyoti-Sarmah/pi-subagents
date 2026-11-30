import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "tools/trial-blocks.ts");
const spec = path.join(root, "docs/evidence/ticket-11-blocks/blocks.json");

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: root, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return { ...value };
}

function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  const out: unknown[] = [...value];
  return out;
}

function temp(t: { after(fn: () => void): void }): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-trial-blocks-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("every one of the 40 committed blocks fails on its pristine source and passes with its reference, within scope", () => {
  const result = run(["controls", "--spec", spec]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /controls passed for 40 blocks/);
});

test("build writes sources with stubs, checks outside the sources, and a drive config", (t) => {
  const out = path.join(temp(t), "corpus");
  const result = run(["build", "--spec", spec, "--out", out, "--seed", "1130"]);
  assert.equal(result.status, 0, result.stderr);
  const config = record(JSON.parse(fs.readFileSync(path.join(out, "trial.json"), "utf8")));
  assert.equal(config.seed, 1130);
  const blocks = list(config.blocks);
  assert.equal(blocks.length, 40);
  const ids = new Set<string>();
  for (const item of blocks) {
    const block = record(item);
    assert.equal(typeof block.blockId, "string");
    ids.add(String(block.blockId));
    const source = String(block.source);
    assert.ok(path.isAbsolute(source) && source.startsWith(path.join(out, "sources")));
    const allowed = list(block.allowedPaths);
    assert.equal(allowed.length, 2);
    for (const file of allowed) assert.match(fs.readFileSync(path.join(source, String(file)), "utf8"), /not implemented/);
    const check = list(block.check);
    for (const part of check) assert.ok(!String(part).startsWith(path.join(out, "sources")), "checks live outside the sources");
  }
  assert.equal(ids.size, 40);
});

test("controls name a block whose expected value is wrong", (t) => {
  const directory = temp(t);
  const parsed = record(JSON.parse(fs.readFileSync(spec, "utf8")));
  const blocks = list(parsed.blocks);
  const first = record(blocks[0]);
  const functions = list(first.functions);
  const fn = record(functions[0]);
  const cases = list(fn.cases);
  const broken = { ...first, functions: [{ ...fn, cases: [{ ...record(cases[0]), expected: "wrong" }] }, ...functions.slice(1)] };
  const file = path.join(directory, "spec.json");
  fs.writeFileSync(file, JSON.stringify({ ...parsed, blocks: [broken] }));
  const result = run(["controls", "--spec", file]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`${String(first.blockId)}: reference fails its check`));
});
