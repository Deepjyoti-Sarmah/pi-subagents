import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CHECK, assertPasses, assertRefused, change, commit, createRepository, gate, record, recordRedThenGreen, recordRedThenGreenAfterRed, review } from "../support/ledger.ts";

test("the gate reports a test changed between red and green and needs an independent approval of it", (t) => {
  for (const file of ["test/a.txt", "src/a.test.ts", "package.json"]) {
    const repo = createRepository(t);
    change(repo, file, "strong");
    change(repo, "test/kept.txt", "kept");
    commit(repo);
    assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
    change(repo, file, "weak");
    recordRedThenGreenAfterRed(repo);
    const refused = gate(repo);
    assertRefused(refused);
    assert.match(refused.output, new RegExp(file.replace(".", "\\.")));
    assert.doesNotMatch(refused.output, /kept\.txt/);
    assertPasses(review(repo, "a1", "approve"));
    assertRefused(gate(repo));
    assertPasses(review(repo, "reviewer", "approve"));
    const passed = gate(repo);
    assertPasses(passed);
    assert.match(passed.output, new RegExp(file.replace(".", "\\.")));
  }
});

test("a second red cannot hide that a test was weakened after the first", (t) => {
  const repo = createRepository(t);
  change(repo, "test/a.txt", "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "test/a.txt", "weak");
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  recordRedThenGreenAfterRed(repo);
  assertRefused(gate(repo));
});

test("a deleted test is reported, an added test is not", (t) => {
  const repo = createRepository(t);
  change(repo, "test/a.txt", "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "test/b.txt", "new");
  recordRedThenGreenAfterRed(repo);
  assertPasses(gate(repo));
  fs.rmSync(path.join(repo, "test/a.txt"));
  recordRedThenGreenAfterRed(repo);
  assertRefused(gate(repo));
});

test("an approval counts only for the tree it ran on", (t) => {
  const repo = createRepository(t);
  change(repo, "test/a.txt", "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "test/a.txt", "weak");
  recordRedThenGreenAfterRed(repo);
  assertPasses(review(repo, "reviewer", "approve"));
  change(repo, "test/a.txt", "weaker");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  assertRefused(gate(repo));
});

test("a rejecting review is recorded whatever its command did, and blocks until another actor approves", (t) => {
  for (const shell of ["true", "echo reproduced; exit 1"]) {
    const repo = createRepository(t);
    recordRedThenGreen(repo);
    assertPasses(review(repo, "reviewer", "approve"));
    assertPasses(gate(repo));
    assertPasses(review(repo, "reviewer", "reject", shell));
    assertRefused(gate(repo));
    assertPasses(review(repo, "a1", "approve"));
    assertRefused(gate(repo));
    assertPasses(review(repo, "reviewer", "approve"));
    assertPasses(gate(repo));
  }
});

test("a rejection outlives the tree it was made on", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(review(repo, "reviewer", "reject"));
  change(repo, "code.txt", "fixed again");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  assertRefused(gate(repo));
});

test("a review needs a verdict, an approval needs a passing command, and only reviews have verdicts", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "review", "true"));
  assertRefused(review(repo, "reviewer", "maybe"));
  assertRefused(review(repo, "reviewer", "approve", "exit 1"));
  assertRefused(review(repo, "reviewer", "reject", "exit 127"));
  assertRefused(record(repo, "green", "true", "--verdict", "approve"));
  assertPasses(review(repo, "reviewer", "approve"));
});
