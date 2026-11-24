import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CHECK, approveThenGate, assertPasses, assertRefused, change, commit, createRepository, gate, record, recordRedThenGreen, recordRedThenGreenAfterRed, review } from "../support/ledger.ts";

test("the gate reports a test changed between red and green and lets an independent approval accept it", (t) => {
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
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /changed between red and green: test\/a\.txt/);
});

test("a deleted test is reported, an added test is not", (t) => {
  const repo = createRepository(t);
  change(repo, "test/a.txt", "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "test/b.txt", "new");
  recordRedThenGreenAfterRed(repo);
  const added = approveThenGate(repo);
  assertPasses(added);
  assert.doesNotMatch(added.output, /changed between/);
  fs.rmSync(path.join(repo, "test/a.txt"));
  recordRedThenGreenAfterRed(repo);
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /changed between red and green: test\/a\.txt/);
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
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
  change(repo, "code.txt", "fixed, rejected elsewhere");
  assertPasses(review(repo, "reviewer", "reject"));
  change(repo, "code.txt", "fixed again");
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

test("the gate refuses a ticket that nobody approved", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /no review of this tree/);
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
});

test("an approval of an earlier tree does not count, even when nothing else changed", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(review(repo, "reviewer", "approve"));
  change(repo, "notes.txt", "x");
  commit(repo);
  assertPasses(record(repo, "green", CHECK));
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /^refused: no review of this tree$/m);
});

test("an approval of another ticket does not count", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(record(repo, "review", "true", "--actor", "reviewer", "--verdict", "approve", "--ticket", "02"));
  assertRefused(gate(repo));
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
});

test("only the latest review of the tree counts, whoever made the others", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(review(repo, "reviewer", "reject"));
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
  assertPasses(review(repo, "reviewer2", "reject"));
  const rejected = gate(repo);
  assertRefused(rejected);
  assert.match(rejected.output, /refused: .*reject/);
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
  assertPasses(review(repo, "a1", "approve"));
  const own = gate(repo);
  assertRefused(own);
  assert.match(own.output, /refused: .*a1 recorded a red or green/);
});

test("a red or a green makes its actor an implementor, even when recorded after the approval", (t) => {
  const byRed = createRepository(t);
  assertPasses(record(byRed, "red", CHECK, "--expect", "not fixed", "--actor", "red-only"));
  recordRedThenGreenAfterRed(byRed);
  assertPasses(review(byRed, "red-only", "approve"));
  assertRefused(gate(byRed));
  const byGreen = createRepository(t);
  recordRedThenGreen(byGreen);
  assertPasses(review(byGreen, "reviewer", "approve"));
  assertPasses(gate(byGreen));
  assertPasses(record(byGreen, "green", CHECK, "--actor", "reviewer"));
  assertRefused(gate(byGreen));
});

test("a reviewer's own mutants, reproductions and work on other tickets do not disqualify it", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "code.txt", "broken");
  assertPasses(record(repo, "mutant", CHECK, "--expect", "not fixed", "--label", "m1", "--actor", "reviewer"));
  change(repo, "code.txt", "fixed");
  assertPasses(record(repo, "green", "true", "--actor", "reviewer", "--ticket", "02"));
  assertPasses(review(repo, "reviewer", "reject", "echo reproduced; exit 1"));
  assertPasses(review(repo, "reviewer", "approve", CHECK));
  assertPasses(gate(repo));
});

test("test files whose names share everything before a tab are told apart", (t) => {
  const repo = createRepository(t);
  for (const name of ["test/a\tb", "test/a\tc"]) change(repo, name, "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  change(repo, "test/a\tb", "weak");
  recordRedThenGreenAfterRed(repo);
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /changed between red and green: test\/a\tb$/m);
  assert.doesNotMatch(refused.output, /a\tc/);
});

test("every kind of test file is watched, at any depth, and a name that only looks like one is not", (t) => {
  const watched = ["test/deep/er/a", "x/y/test/a", "tests/a", "x/__tests__/a", "x/a.spec.js", "x/y/a.test.mjs", "x/y/package.json"];
  const others = ["latest/a", "x/mytests/a", "x/a.spec", "x/atest.js", "x/a.tests.js", "x/package.json.bak", "x/my-package.json", "x/test"];
  const repo = createRepository(t);
  for (const name of [...watched, ...others]) change(repo, name, "strong");
  commit(repo);
  assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
  for (const name of [...watched, ...others]) change(repo, name, "weak");
  recordRedThenGreenAfterRed(repo);
  const refused = gate(repo);
  assertRefused(refused);
  const reported = refused.output.split("\n").flatMap((line) => /^changed between red and green: (.*)$/.exec(line)?.[1] ?? []);
  assert.deepEqual(reported.sort(), watched.sort());
});
