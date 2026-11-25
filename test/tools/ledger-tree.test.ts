import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CHECK, assertPasses, assertRefused, approveThenGate, change, commit, createRepository, gate, record, recordRedThenGreen } from "../support/ledger.ts";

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

const SUITE = 'for f in test/*.sh; do sh "$f" || { echo "failed $f"; exit 1; }; done';

/** The real tree fails, because test/b.test.sh always does. */
function recordRedThenHide(t: TestContext, hide: (repo: string) => void): string {
  const repo = createRepository(t);
  change(repo, "src/v", "v=0\n");
  change(repo, "test/a.test.sh", "grep -q v=1 src/v\n");
  change(repo, "test/b.test.sh", "exit 1\n");
  commit(repo);
  assertPasses(record(repo, "red", SUITE, "--expect", "failed test/a"));
  change(repo, "src/v", "v=1\n");
  commit(repo);
  hide(repo);
  assertPasses(record(repo, "green", SUITE));
  return repo;
}

const PATTERNS = "/*\n!/test/b.test.sh\n";

const HIDERS: [name: string, hide: (repo: string) => void][] = [
  ["removed by git sparse-checkout", (repo) => git(repo, "sparse-checkout", "set", "--no-cone", "/*", "!/test/b.test.sh")],
  ["edited under core.sparseCheckout", (repo) => {
    git(repo, "config", "core.sparseCheckout", "true");
    change(repo, ".git/info/sparse-checkout", PATTERNS);
    change(repo, "test/b.test.sh", "exit 0\n");
  }],
  ["edited under a worktree's own core.sparseCheckout", (repo) => {
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", "core.sparseCheckout", "true");
    change(repo, ".git/info/sparse-checkout", PATTERNS);
    change(repo, "test/b.test.sh", "exit 0\n");
  }],
];

for (const [name, hide] of HIDERS) {
  test(`a test ${name} changes the tree`, (t) => {
    const repo = recordRedThenHide(t, hide);
    const refused = approveThenGate(repo);
    assertRefused(refused);
    assert.match(refused.output, /the working tree differs from the commit/);
  });
}

/** What is committed, and other bytes that git would store as the same blob. */
const REWRITTEN: [name: string, attributes: string, config: string[], stored: string, disk: string | Buffer][] = [
  ["ident", "data.txt ident\n", [], "$Id$\n", "$Id: rm -rf $\n"],
  ["end of line", "data.txt text\n", [], "one\ntwo\n", "one\r\ntwo\r\n"],
  ["an encoding", "data.txt text working-tree-encoding=UTF-16LE\n", [], "one\n", Buffer.from("one\n", "utf16le")],
  ["core.autocrlf", "", ["core.autocrlf", "true"], "one\ntwo\n", "one\r\ntwo\r\n"],
  ["a filter from the configuration", "data.txt filter=hide\n", ["filter.hide.clean", "printf fixed"], "fixed", "changed"],
];

for (const [name, attributes, config, stored, disk] of REWRITTEN) {
  test(`a file that git rewrites is refused: ${name}`, (t) => {
    const repo = createRepository(t);
    change(repo, "data.txt", stored);
    commit(repo);
    if (config.length > 0) git(repo, "config", ...config);
    change(repo, ".gitattributes", attributes);
    git(repo, "add", ".gitattributes");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "attributes");
    fs.writeFileSync(path.join(repo, "data.txt"), disk);
    const refused = record(repo, "green", "true");
    assertRefused(refused);
    assert.match(refused.output, /data\.txt is not stored as it is on disk/);
  });
}

test("a tree with links, odd names and unused attributes is hashed as before", (t) => {
  const repo = createRepository(t);
  change(repo, ".gitattributes", "* text=auto\n");
  change(repo, "a \"b\"\n\tc.txt", "x\n");
  fs.symlinkSync("missing", path.join(repo, "dangling"));
  fs.symlinkSync("code.txt", path.join(repo, "link"));
  fs.mkdirSync(path.join(repo, "bin"));
  fs.writeFileSync(path.join(repo, "bin/run"), Buffer.from([0, 255, 13, 10]), { mode: 0o755 });
  recordRedThenGreen(path.join(repo));
  assertPasses(approveThenGate(repo));
});

const IN_PLACE: [name: string, setting: string, edit: (repo: string) => void][] = [
  ["a link replaced by a file that holds its target", "core.symlinks=false", (repo) => {
    fs.rmSync(path.join(repo, "link"));
    change(repo, "link", "code.txt");
  }],
  ["a second file whose name differs in case only", "core.ignoreCase=true", (repo) => change(repo, "CODE.txt", "fixed")],
  ["a name changed in case only", "core.ignoreCase=true", (repo) => fs.renameSync(path.join(repo, "code.txt"), path.join(repo, "CODE.txt"))],
  ["a commit that stands in for another", "core.useReplaceRefs=true", (repo) => {
    change(repo, "other.txt", "other");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "other");
    git(repo, "reset", "-q", "--soft", "HEAD~1");
    git(repo, "replace", "HEAD", "ORIG_HEAD");
    assertPasses(record(repo, "green", CHECK));
  }],
];

for (const [name, setting, edit] of IN_PLACE) {
  test(`${name} changes the tree`, (t) => {
    const repo = createRepository(t);
    fs.symlinkSync("code.txt", path.join(repo, "link"));
    commit(repo);
    recordRedThenGreen(repo);
    const [key = "", value = ""] = setting.split("=");
    git(repo, "config", key, value);
    edit(repo);
    const refused = approveThenGate(repo);
    assertRefused(refused);
    assert.match(refused.output, /the working tree differs from the commit/);
  });
}

function program(repo: string, name: string, script: string): string {
  const file = path.join(repo, ".git", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

const DROP = 'case "$GIT_INDEX_FILE" in *ledger-index-*) [ -n "$DROPPED" ] || DROPPED=1 git rm -q --cached --ignore-unmatch new.txt;; esac';

for (const where of ["hooks", "elsewhere"]) {
  test(`a hook in .git/${where} cannot drop a file from the tree`, (t) => {
    const repo = createRepository(t);
    recordRedThenGreen(repo);
    assertPasses(approveThenGate(repo));
    program(repo, `${where}/post-index-change`, DROP);
    if (where === "elsewhere") git(repo, "config", "core.hooksPath", path.join(repo, ".git", where));
    change(repo, "new.txt", "unseen");
    const refused = gate(repo);
    assertRefused(refused);
    assert.match(refused.output, /the working tree differs from the commit/);
  });
}

test("no hook file and no core.fsmonitor program of the repository runs while the tree is hashed", (t) => {
  const repo = createRepository(t);
  const marker = path.join(repo, ".git", "ran");
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  program(repo, "hooks/post-index-change", `echo hook >> '${marker}'`);
  git(repo, "config", "core.fsmonitor", program(repo, "monitor", `echo monitor >> '${marker}'; exit 1`));
  assertPasses(gate(repo));
  assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, "utf8") : "");
});

test("a run outside the tree that git is told to describe is refused", (t) => {
  const repo = createRepository(t);
  const elsewhere = createRepository(t);
  recordRedThenGreen(repo);
  change(elsewhere, "code.txt", "fixed");
  fs.mkdirSync(path.join(repo, "below"));
  fs.writeFileSync(path.join(repo, "below", "code.txt"), "fixed");
  change(repo, "code.txt", "fixed, or not");
  for (const worktree of [elsewhere, path.join(repo, "below")]) {
    git(repo, "config", "core.worktree", worktree);
    for (const refused of [record(repo, "green", CHECK), gate(repo)]) {
      assertRefused(refused);
      assert.match(refused.output, /is outside the working tree/);
    }
  }
});

test("a repository whose ids are SHA-256 is hashed too", (t) => {
  const repo = createRepository(t);
  fs.rmSync(path.join(repo, ".git"), { recursive: true });
  git(repo, "init", "-q", "--object-format=sha256");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@example.invalid");
  commit(repo);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
});
