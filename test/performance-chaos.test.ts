import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";

const runner = path.resolve("tools/performance-chaos.ts");

test("the chaos schedule is seeded, reproducible, and covers every fault class", () => {
  const args = [runner, "--plan-only", "--seed", "10", "--runs", "200"];
  const first = spawnSync(process.execPath, args, { encoding: "utf8" });
  const second = spawnSync(process.execPath, args, { encoding: "utf8" });
  const otherSeed = spawnSync(process.execPath, [runner, "--plan-only", "--seed", "11", "--runs", "200"], { encoding: "utf8" });

  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(otherSeed.status, 0, otherSeed.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.notEqual(first.stdout, otherSeed.stdout);
  assert.equal(first.stdout, `${JSON.stringify({
    seed: 10,
    runs: 200,
    counts: { latency: 29, rate429: 29, server500: 29, cutStream: 29, kill: 28, hang: 28, diskError: 28 },
    sample: ["server500", "latency", "cutStream", "cutStream", "kill", "hang", "kill", "cutStream", "server500", "server500"],
  })}\n`);
});
