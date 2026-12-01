import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const blocksTool = path.join(root, "tools/trial-blocks.ts");
const trialTool = path.join(root, "tools/live-trial.ts");
const spec11 = path.join(root, "docs/evidence/ticket-11-blocks/blocks.json");
const spec13 = path.join(root, "docs/evidence/ticket-13-blocks/blocks.json");
const pilot13 = path.join(root, "docs/evidence/ticket-13-blocks/pilot.json");

function run(tool: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: "utf8" });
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ticket-13-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a check reports a BigInt answer as a failed case instead of crashing", (t) => {
  const out = path.join(temp(t), "corpus");
  assert.equal(run(blocksTool, ["build", "--spec", spec11, "--out", out, "--seed", "1"]).status, 0);
  const workspace = path.join(path.dirname(out), "ws");
  fs.cpSync(path.join(out, "sources", "numbers"), workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, "lib", "binomial.js"), "export function binomial() { return 10n; }\n");
  const check = spawnSync(process.execPath, [path.join(out, "checks", "check.mjs"), path.join(out, "checks", "n10.json")], { cwd: workspace, encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.doesNotMatch(check.stderr, /TypeError/);
  assert.match(check.stdout, /FAIL binomial\[5,2\] got "10n" want 10/);
});

test("build sets the per-run timeout from --timeout-ms", (t) => {
  const out = path.join(temp(t), "corpus");
  assert.equal(run(blocksTool, ["build", "--spec", spec11, "--out", out, "--seed", "1", "--timeout-ms", "2700000"]).status, 0);
  assert.equal(record(JSON.parse(fs.readFileSync(path.join(out, "trial.json"), "utf8"))).timeoutMs, 2_700_000);
});

function row(blockId: string, arm: string, peak: number, childRuns: number): Record<string, unknown> {
  return { runId: `${blockId}-${arm}`, blockId, arm, terminalState: "done", parentPeakTokens: peak, totalTokens: peak, elapsedMs: 1, claimedDone: true, groundTruthComplete: true, valid: true, childRuns };
}

test("analyze reports how often the children arm delegated and decides at --min-pairs", (t) => {
  const directory = temp(t);
  const input = path.join(directory, "raw.jsonl");
  const rows = [row("b1", "solo", 1000, 0), row("b1", "children", 500, 2), row("b2", "solo", 1000, 0), row("b2", "children", 900, 0)];
  fs.writeFileSync(input, rows.map((item) => JSON.stringify(item)).join("\n") + "\n");
  const decided = run(trialTool, ["analyze", "--input", input, "--output", path.join(directory, "a.jsonl"), "--min-pairs", "2"]);
  assert.equal(decided.status, 0, decided.stderr);
  const summary = record(record(JSON.parse(decided.stdout)).summary);
  assert.deepEqual(record(summary.delegation), { childrenRuns: 2, runsThatDelegated: 1, childRunsTotal: 2 });
  assert.notEqual(record(summary.decision).result, "inconclusive");
  const fallback = run(trialTool, ["analyze", "--input", input, "--output", path.join(directory, "b.jsonl")]);
  assert.equal(record(record(record(JSON.parse(fallback.stdout)).summary).decision).result, "inconclusive");
});

test("the ticket 13 corpus has 80 main and 3 pilot blocks of 10 functions, no shared ids, and all controls pass", () => {
  const main = list(record(JSON.parse(fs.readFileSync(spec13, "utf8"))).blocks).map(record);
  const pilot = list(record(JSON.parse(fs.readFileSync(pilot13, "utf8"))).blocks).map(record);
  assert.equal(main.length, 80);
  assert.equal(pilot.length, 3);
  for (const block of [...main, ...pilot]) assert.equal(list(block.functions).length, 10);
  const ids = new Set(main.map((block) => String(block.blockId)));
  for (const block of pilot) assert.ok(!ids.has(String(block.blockId)));
  const signatures = new Set(main.map((block) => list(block.functions).map((f) => String(record(f).name)).sort().join(",")));
  assert.equal(signatures.size, 80, "no two main blocks ask for the same functions");
  for (const file of [spec13, pilot13]) {
    const result = run(blocksTool, ["controls", "--spec", file]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
  }
});
