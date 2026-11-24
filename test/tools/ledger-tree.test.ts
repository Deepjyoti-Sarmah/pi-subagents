import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { assertPasses, assertRefused, approveThenGate, change, commit, createRepository, gate, record, recordRedThenGreen } from "../support/ledger.ts";

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

test("a repository inside the repository is refused, because the tree does not cover its files", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  fs.cpSync(createRepository(t), path.join(repo, "inner"), { recursive: true });
  for (const prepare of [() => undefined, () => commit(repo)]) {
    prepare();
    const refused = record(repo, "green", "true");
    assertRefused(refused);
    assert.match(refused.output, /inner is a repository of its own/);
    assertRefused(gate(repo));
  }
  fs.mkdirSync(path.join(repo, "sub"));
  const elsewhere = record(path.join(repo, "sub"), "green", "true");
  assertRefused(elsewhere);
  assert.match(elsewhere.output, /inner is a repository of its own/);
});

test("a change of file mode counts even where git is told to ignore it", (t) => {
  const repo = createRepository(t);
  git(repo, "config", "core.fileMode", "false");
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  fs.chmodSync(path.join(repo, "code.txt"), 0o755);
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, /the working tree differs from the commit/);
});

test("attributes outside the tree are refused or ignored, because a filter in them can hide a change", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  git(repo, "config", "filter.hide.clean", "printf fixed");
  change(repo, "code.txt", "changed");
  change(repo, ".git/info/attributes", "code.txt filter=hide\n");
  const refused = record(repo, "green", "true");
  assertRefused(refused);
  assert.match(refused.output, /info\/attributes/);
  fs.rmSync(path.join(repo, ".git/info/attributes"));
  change(repo, ".git/everywhere", "code.txt filter=hide\n");
  git(repo, "config", "core.attributesFile", path.join(repo, ".git/everywhere"));
  const ignored = approveThenGate(repo);
  assertRefused(ignored);
  assert.match(ignored.output, /the working tree differs from the commit/);
});
