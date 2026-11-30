import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const runner = path.resolve("tools/performance-chaos.ts");
const evidence = path.resolve("docs/evidence/performance/chaos-seed-10.json");

/** Read once from the runner itself, so the limits come from the one shared file. */
function limits(): Record<string, number> {
  const result = spawnSync(process.execPath, [runner, "--print-budgets"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const parsed: unknown = JSON.parse(result.stdout);
  assert.ok(typeof parsed === "object" && parsed !== null);
  const entries: [string, unknown][] = Object.entries(parsed);
  assert.ok(entries.length > 0);
  const out: Record<string, number> = {};
  for (const [name, value] of entries) {
    if (typeof value !== "number") assert.fail(`${name} is not a number`);
    out[name] = value;
  }
  return out;
}

function check(aggregate: Record<string, unknown>): { status: number | null; stderr: string } {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-budgets-"));
  try {
    const file = path.join(directory, "run.json");
    fs.writeFileSync(file, JSON.stringify({ aggregate }));
    const result = spawnSync(process.execPath, [runner, "--check-budgets", file], { encoding: "utf8" });
    return { status: result.status, stderr: result.stderr };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("the recorded seed-10 chaos run is within every performance budget", () => {
  const result = spawnSync(process.execPath, [runner, "--check-budgets", evidence], { encoding: "utf8" });
  assert.equal(result.stderr, "");
  assert.equal(result.status, 0);
});

test("a measurement over any one budget is reported by name", () => {
  const budgets = limits();
  const atLimit = { ...budgets };
  assert.deepEqual(check(atLimit), { status: 0, stderr: "" });
  for (const [name, limit] of Object.entries(budgets)) {
    const over = check({ ...atLimit, [name]: limit + 1 });
    assert.equal(over.status, 1, name);
    assert.equal(over.stderr, `performance budgets exceeded: ${name}: ${limit + 1} exceeds ${limit}\n`);
  }
});

test("a budget that was not measured is a violation", () => {
  const budgets = limits();
  const missing = check({ ...budgets, spawnLatencyP99Ms: null });
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, "performance budgets exceeded: spawnLatencyP99Ms: not measured\n");
});
