import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LEDGER, assertPasses, assertRefused, change, commit, createRepository, ledgerFile, record, runLedger } from "../support/ledger.ts";

test("a red or mutant needs a stated reason, and a missing command is not a reason", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  change(repo, "code.txt", "broken");
  for (const kind of ["red", "mutant"]) {
    assertRefused(record(repo, kind, "echo boom; exit 1"));
    assertRefused(record(repo, kind, "echo boom; exit 1", "--expect", ""));
    assertRefused(record(repo, kind, "echo boom; exit 1", "--expect", "  "));
    assertRefused(record(repo, kind, "no-such-command-here", "--expect", "not found"));
    assertRefused(record(repo, kind, "echo boom; exit 127", "--expect", "boom"));
    assertRefused(record(repo, kind, "echo boom; exit 126", "--expect", "boom"));
    assertRefused(record(repo, kind, "echo boom; kill -9 $$", "--expect", "boom"));
    assertPasses(record(repo, kind, "echo boom; exit 125", "--expect", "boom"));
  }
  assertRefused(record(repo, "green", "echo boom", "--expect", "boom"));
});

test("a mutant needs an earlier green, and each ticket is compared with its own greens", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
  assertPasses(record(repo, "green", "true"));
  change(repo, "code.txt", "another agent's tree");
  assertPasses(record(repo, "green", "true", "--ticket", "02"));
  assertRefused(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom", "--ticket", "03"));
  assertPasses(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
  change(repo, "code.txt", "one");
  assertRefused(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
});

test("a run that creates a commit is refused even when the files stay the same", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "green", "git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m x"));
});

test("git variables in the environment cannot point the run at another tree", (t) => {
  const [repo, other] = [createRepository(t), createRepository(t)];
  change(other, "code.txt", "other");
  const result = spawnSync(process.execPath, [LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "true"], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_WORK_TREE: other, GIT_DIR: path.join(repo, ".git") } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(fs.readFileSync(ledgerFile(repo), "utf8"), /"tree":"62d18f9805d12dde005fc30f21b804d7344c9c39"/);
});

test("what the command wrote to stderr is kept and counts as its output", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "red", "echo out; echo boom >&2; exit 1", "--expect", "boom"));
  const hash = createHash("sha256").update("out\nboom\n").digest("hex");
  assert.ok(fs.readdirSync(path.join(repo, ".git/evidence/outputs")).includes(hash), "stdout, then stderr");
  assert.equal(fs.readFileSync(path.join(repo, ".git/evidence/outputs", hash), "utf8"), "out\nboom\n");
  assert.match(fs.readFileSync(ledgerFile(repo), "utf8"), new RegExp(`"outputHash":"${hash}"`));
});

test("a mutant is refused when the tree equals any green tree of the ticket, not only the last", (t) => {
  const repo = createRepository(t);
  for (const text of ["first", "second", "third"]) {
    change(repo, "code.txt", text);
    assertPasses(record(repo, "green", "true"));
  }
  for (const text of ["first", "second", "third"]) {
    change(repo, "code.txt", text);
    assertRefused(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
  }
  change(repo, "code.txt", "fourth");
  assertPasses(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
});

test("a run in a subdirectory covers the whole tree", (t) => {
  const repo = createRepository(t);
  change(repo, "sub/a.txt", "a");
  commit(repo);
  const result = record(path.join(repo, "sub"), "green", "echo changed > ../code.txt");
  assertRefused(result);
  assert.match(result.output, /the tree or commit changed/);
});

test("a mutant that fails for another reason than the stated one is refused", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  change(repo, "code.txt", "broken");
  const refused = record(repo, "mutant", "echo other; exit 1", "--expect", "boom");
  assertRefused(refused);
  assert.match(refused.output, /not for the stated reason/);
});

test("a run without -- is refused before anything is run", (t) => {
  const refused = runLedger(createRepository(t), "run", "--actor", "a1");
  assertRefused(refused);
  assert.match(refused.output, /put the command after --/);
});
