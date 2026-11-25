import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { CHECK, approveThenGate, assertPasses, assertRefused, change, commit, createRepository, record, recordRedThenGreen, runLedger } from "../support/ledger.ts";

test("the gate refuses evidence that is only about an earlier tree", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  change(repo, "code.txt", "reverted");
  assertRefused(approveThenGate(repo));
  commit(repo);
  assertRefused(approveThenGate(repo));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(approveThenGate(repo));
});

test("the gate refuses an uncommitted or untracked change", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assertPasses(record(repo, "green", CHECK));
  assertRefused(approveThenGate(repo));
  commit(repo);
  assertPasses(approveThenGate(repo));
  change(repo, "new.txt", "x");
  assertRefused(approveThenGate(repo));
});

test("a tracked file that is also ignored still counts", (t) => {
  const repo = createRepository(t);
  change(repo, ".gitignore", "code.txt\n");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "fix"], { cwd: repo }).status, 0);
  assertPasses(record(repo, "green", CHECK));
  assertPasses(approveThenGate(repo));
  change(repo, "code.txt", "reverted");
  assertRefused(approveThenGate(repo));
});

test("the gate refuses a red recorded after the green", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "code.txt", "one");
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assertRefused(approveThenGate(repo));
  assertPasses(record(repo, "green", CHECK));
  assertPasses(approveThenGate(repo));
});

test("the gate refuses a red and green from different directories", (t) => {
  const repo = createRepository(t);
  change(repo, "sub/code.txt", "fixed");
  change(repo, "sub/other.txt", "x");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "other.txt", "x");
  commit(repo);
  assertPasses(record(path.join(repo, "sub"), "green", CHECK));
  assertRefused(approveThenGate(repo));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  assertPasses(approveThenGate(path.join(repo, "sub")));
});

test("a surviving mutant is recorded and blocks the gate until the same mutant is caught", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "code.txt", "mutated but fixed");
  const survivor = record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m1");
  assert.equal(survivor.status, 1);
  assert.match(survivor.output, /mutant survived/);
  change(repo, "code.txt", "fixed");
  assertRefused(approveThenGate(repo));
  change(repo, "code.txt", "broken");
  assertPasses(record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m2"));
  change(repo, "code.txt", "fixed");
  assertRefused(approveThenGate(repo));
  change(repo, "code.txt", "broken");
  assertPasses(record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m1"));
  change(repo, "code.txt", "fixed");
  assertPasses(approveThenGate(repo));
});

test("the gate reads only the named ticket, and a ticket without evidence is refused", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(record(repo, "red", "echo boom; exit 1", "--expect", "boom", "--ticket", "02"));
  assertPasses(approveThenGate(repo));
  assertRefused(approveThenGate(repo, "02"));
  assertRefused(approveThenGate(repo, "99"));
  assertRefused(runLedger(repo, "gate"));
  assertRefused(runLedger(repo, "gate", "--ticket", " "));
});

test("one label's red cannot stand in for another's", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(record(repo, "green", CHECK, "--label", "c2"));
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, /c2/);
});

test("the same label finished by another actor still passes", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", CHECK, "--actor", "a2"));
  assertPasses(approveThenGate(repo));
});

test("a survivor stays until the same command in the same directory catches it", (t) => {
  const repo = createRepository(t);
  change(repo, "sub/code.txt", "one");
  commit(repo);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  const mutate = (cwd: string, text: string, shell: string) => {
    change(repo, "code.txt", text);
    const result = record(cwd, "mutant", shell, "--expect", "not fixed", "--label", "m1");
    change(repo, "code.txt", "fixed");
    return result;
  };
  assert.match(mutate(repo, "mutated but fixed", CHECK).output, /mutant survived/);
  assertPasses(mutate(repo, "broken", `${CHECK} # another command`));
  assertPasses(mutate(path.join(repo, "sub"), "broken", CHECK));
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, /mutant m1 survived/);
  assertPasses(mutate(repo, "broken", CHECK));
  assertPasses(approveThenGate(repo));
});

test("the gate sees a change outside the directory it is run in", (t) => {
  const repo = createRepository(t);
  change(repo, "sub/a.txt", "a");
  commit(repo);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  change(repo, "code.txt", "reverted");
  assertRefused(approveThenGate(path.join(repo, "sub")));
});

test("a red on the gated tree is no proof, though an earlier red had the same command", (t) => {
  const repo = createRepository(t);
  const shell = "echo boom; exit 1";
  assertPasses(record(repo, "red", shell, "--expect", "boom"));
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  assertPasses(record(repo, "red", shell, "--expect", "boom"));
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, /c1: its last run is not a green/);
});

test("the gate names the test files that changed, package.json among them, and no other file", (t) => {
  const repo = createRepository(t);
  for (const name of ["package.json", "sub/package.json", "test/a.ts", "a.spec.ts", "src/a.ts", "package.json.txt"]) change(repo, name, "one");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  for (const name of ["package.json", "sub/package.json", "test/a.ts", "a.spec.ts", "src/a.ts", "package.json.txt"]) change(repo, name, "two");
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  const result = approveThenGate(repo);
  assertPasses(result);
  const named = result.output.split("\n").filter((line) => line.startsWith("changed between"));
  assert.deepEqual(named, ["a.spec.ts", "package.json", "sub/package.json", "test/a.ts"].map((name) => `changed between red and green: ${name}`));
});

test("a green on another tree is no red", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", "true"));
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, /no earlier red/);
});

test("a test file that changed after an earlier green, but not since the red, is not named", (t) => {
  const repo = createRepository(t);
  change(repo, "code.txt", "fixed");
  change(repo, "test/a.txt", "weak");
  assertPasses(record(repo, "green", CHECK));
  change(repo, "code.txt", "one");
  change(repo, "test/a.txt", "strong");
  recordRedThenGreen(repo);
  const passed = approveThenGate(repo);
  assertPasses(passed);
  assert.doesNotMatch(passed.output, /changed between/);
});
