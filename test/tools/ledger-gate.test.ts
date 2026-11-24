import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { CHECK, assertPasses, assertRefused, change, commit, createRepository, gate, record, recordRedThenGreen, runLedger } from "../support/ledger.ts";

test("the gate refuses evidence that is only about an earlier tree", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(gate(repo));
  change(repo, "code.txt", "reverted");
  assertRefused(gate(repo));
  commit(repo);
  assertRefused(gate(repo));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(gate(repo));
});

test("the gate refuses an uncommitted or untracked change", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assertPasses(record(repo, "green", CHECK));
  assertRefused(gate(repo));
  commit(repo);
  assertPasses(gate(repo));
  change(repo, "new.txt", "x");
  assertRefused(gate(repo));
});

test("a tracked file that is also ignored still counts", (t) => {
  const repo = createRepository(t);
  change(repo, ".gitignore", "code.txt\n");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qam", "fix"], { cwd: repo }).status, 0);
  assertPasses(record(repo, "green", CHECK));
  assertPasses(gate(repo));
  change(repo, "code.txt", "reverted");
  assertRefused(gate(repo));
});

test("the gate refuses a red recorded after the green", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "code.txt", "one");
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  assertRefused(gate(repo));
  assertPasses(record(repo, "green", CHECK));
  assertPasses(gate(repo));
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
  assertRefused(gate(repo));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  assertPasses(gate(path.join(repo, "sub")));
});

test("a surviving mutant is recorded and blocks the gate until the same mutant is caught", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "code.txt", "mutated but fixed");
  const survivor = record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m1");
  assert.equal(survivor.status, 1);
  assert.match(survivor.output, /mutant survived/);
  change(repo, "code.txt", "fixed");
  assertRefused(gate(repo));
  change(repo, "code.txt", "broken");
  assertPasses(record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m2"));
  change(repo, "code.txt", "fixed");
  assertRefused(gate(repo));
  change(repo, "code.txt", "broken");
  assertPasses(record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m1"));
  change(repo, "code.txt", "fixed");
  assertPasses(gate(repo));
});

test("the gate reads only the named ticket, and a ticket without evidence is refused", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(record(repo, "red", "echo boom; exit 1", "--expect", "boom", "--ticket", "02"));
  assertPasses(gate(repo));
  assertRefused(runLedger(repo, "gate", "--ticket", "02"));
  assertRefused(runLedger(repo, "gate", "--ticket", "99"));
  assertRefused(runLedger(repo, "gate"));
  assertRefused(runLedger(repo, "gate", "--ticket", " "));
});

test("one label's red cannot stand in for another's", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(record(repo, "green", CHECK, "--label", "c2"));
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /c2/);
});

test("the same label finished by another actor still passes", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "code.txt", "fixed");
  commit(repo);
  assertPasses(record(repo, "green", CHECK, "--actor", "a2"));
  assertPasses(gate(repo));
});
