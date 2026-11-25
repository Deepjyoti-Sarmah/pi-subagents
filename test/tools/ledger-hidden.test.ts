// Ways to keep a change out of the tree that is hashed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { CHECK, LEDGER, assertPasses, assertRefused, approveThenGate, change, commit, createRepository, gate, ledgerFile, record, recordRedThenGreen, review } from "../support/ledger.ts";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function createDirectory(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-aside-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function setVariable(t: TestContext, name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

function writeProgram(file: string, script: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

function prependToGit(t: TestContext, script: string): void {
  const directory = createDirectory(t);
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  writeProgram(path.join(directory, "git"), `${script}; exec '${real}' "$@"`);
  setVariable(t, "PATH", `${directory}:${process.env["PATH"] ?? ""}`);
}

function createApproved(t: TestContext): string {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  return repo;
}

const DIFFERS = /the working tree differs from the commit/;

function assertGateRefuses(repo: string, reason: RegExp): void {
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, reason);
}

function readTrees(repo: string): string[] {
  return [...fs.readFileSync(ledgerFile(repo), "utf8").matchAll(/"tree":"([0-9a-f]+)"/g)].map(([, tree = ""]) => tree);
}

/** Removes new.txt from the index that is being hashed, and leaves a mark. */
const drop = (mark: string) => `echo ran >> '${mark}'; [ -n "$DROPPED" ] || DROPPED=1 git rm -q --cached --ignore-unmatch new.txt`;

const CONFIGURE: [where: string, configure: (repo: string, t: TestContext, key: string, value: string) => void][] = [
  ["the repository", (repo, _t, key, value) => void git(repo, "config", key, value)],
  ["the worktree", (repo, _t, key, value) => {
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(repo, "config", "--worktree", key, value);
  }],
  ["an included file", (repo, _t, key, value) => {
    git(repo, "config", "include.path", "more");
    git(repo, "config", "--file", path.join(repo, ".git/more"), key, value);
  }],
  ["the user", (_repo, t, key, value) => {
    const home = createDirectory(t);
    setVariable(t, "HOME", home);
    git(home, "config", "--file", path.join(home, ".gitconfig"), key, value);
  }],
  ["the system", (repo, t, key, value) => {
    const file = path.join(repo, ".git/system");
    git(repo, "config", "--file", file, key, value);
    prependToGit(t, `export GIT_CONFIG_SYSTEM='${file}'`);
  }],
];

for (const [where, configure] of CONFIGURE) {
  test(`a hook configured by ${where} cannot drop a file from the tree`, (t) => {
    const repo = createApproved(t);
    const mark = path.join(createDirectory(t), "mark");
    configure(repo, t, "hook.any name.command", writeProgram(path.join(repo, ".git/any"), drop(mark)));
    configure(repo, t, "hook.any name.event", "post-index-change");
    change(repo, "new.txt", "unseen");
    assertGateRefuses(repo, DIFFERS);
    assert.equal(fs.existsSync(mark), false);
  });
}

test("a filter program does not run, and a file that names one is refused", (t) => {
  const repo = createRepository(t);
  const mark = path.join(createDirectory(t), "mark");
  git(repo, "config", "filter.quiet.clean", writeProgram(path.join(repo, ".git/quiet"), `echo ran >> '${mark}'; cat`));
  change(repo, ".gitattributes", "code.txt filter=quiet\n");
  const refused = record(repo, "green", "true");
  assertRefused(refused);
  assert.match(refused.output, /code\.txt is not stored as it is on disk/);
  assert.equal(fs.existsSync(mark), false);
  change(repo, ".gitattributes", "code.txt -filter\n");
  assertPasses(record(repo, "green", "true"));
});

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const HASHLESS: [name: string, keys: string[]][] = [
  ["core.splitIndex and index.skipHash", ["core.splitIndex", "index.skipHash"]],
  ["core.splitIndex and feature.manyFiles", ["core.splitIndex", "feature.manyFiles"]],
];

for (const [name, keys] of HASHLESS) {
  test(`the tree is the real one under ${name}`, (t) => {
    const repo = createRepository(t);
    recordRedThenGreen(repo);
    for (const key of keys) git(repo, "config", key, "true");
    assertPasses(approveThenGate(repo));
    assert.equal(readTrees(repo).at(-1), git(repo, "rev-parse", "HEAD^{tree}").trim());
    change(repo, "code.txt", "fixed, or not");
    assertGateRefuses(repo, DIFFERS);
  });

  test(`the empty commit that git makes under ${name} does not pass`, (t) => {
    const repo = createRepository(t);
    for (const key of keys) git(repo, "config", key, "true");
    recordRedThenGreen(repo);
    assert.equal(git(repo, "rev-parse", "HEAD^{tree}").trim(), EMPTY_TREE);
    const refused = approveThenGate(repo);
    assertRefused(refused);
    assert.match(refused.output, DIFFERS);
  });
}

/** Git with one subcommand replaced: what an unknown setting could do to it. */
function replaceGitCommand(t: TestContext, command: string, script: string): void {
  prependToGit(t, `for word; do [ "$word" = ${command} ] && { ${script}; }; done`);
}

test("a tree that does not hold the files that were added is refused", (t) => {
  const repo = createApproved(t);
  git(repo, "hash-object", "-w", "-t", "tree", "/dev/null");
  replaceGitCommand(t, "write-tree", `echo ${EMPTY_TREE}; exit 0`);
  assertGateRefuses(repo, /does not hold the files/);
});

/** Another tree than the one of code.txt and other.txt. */
const OTHER_TREES: [name: string, files: [string, string][]][] = [
  ["with one more file", [["code.txt", "fixed"], ["other.txt", "other"], ["z.txt", "more"]]],
  ["with another file in place of one", [["code.txt", "fixed"], ["other.txt", "changed"]]],
];

for (const [name, files] of OTHER_TREES) {
  test(`a tree ${name} is refused`, (t) => {
    const repo = createRepository(t);
    change(repo, "other.txt", "other");
    recordRedThenGreen(repo);
    const aside = createRepository(t);
    for (const [file, text] of files) change(aside, file, text);
    git(aside, "add", "-A");
    const tree = git(aside, "write-tree").trim();
    fs.cpSync(path.join(aside, ".git/objects"), path.join(repo, ".git/objects"), { recursive: true, force: false });
    replaceGitCommand(t, "write-tree", `echo ${tree}; exit 0`);
    assertGateRefuses(repo, /does not hold the files/);
  });
}

test("an answer of a git command that failed is not used", (t) => {
  const repo = createApproved(t);
  replaceGitCommand(t, "check-attr", "printf 'code.txt\\0filter\\0unspecified\\0'; exit 1");
  assertGateRefuses(repo, /git check-attr -z --stdin filter failed/);
});

test("a setting that git cannot read as a path is refused", (t) => {
  const repo = createRepository(t);
  fs.appendFileSync(path.join(repo, ".git/config"), "[core]\n\tautocrlf\n");
  const refused = record(repo, "green", "true");
  assertRefused(refused);
  assert.match(refused.output, /missing value for 'core\.autocrlf'/);
});

test("a tree without files is refused", (t) => {
  const repo = createApproved(t);
  git(repo, "rm", "-q", "--cached", "code.txt");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "empty");
  change(repo, ".git/info/exclude", "*\n");
  const refused = record(repo, "green", "true");
  assertRefused(refused);
  assert.match(refused.output, /the tree is empty/);
});

test("a commit graph cannot give a commit another tree", (t) => {
  const repo = createRepository(t);
  recordRedThenGreen(repo);
  change(repo, "new.txt", "not committed");
  const ids = [git(repo, "rev-parse", "HEAD^{tree}").trim(), ""];
  git(repo, "add", "-A");
  ids[1] = git(repo, "write-tree").trim();
  assertPasses(record(repo, "green", CHECK));
  git(repo, "commit-graph", "write", "--reachable");
  const graph = path.join(repo, ".git/objects/info/commit-graph");
  const content = fs.readFileSync(graph);
  const [committed = "", other = ""] = ids;
  content.write(other, content.indexOf(committed, 0, "hex"), "hex");
  fs.chmodSync(graph, 0o600);
  fs.writeFileSync(graph, content);
  assert.equal(git(repo, "log", "-1", "--format=%T").trim(), other);
  const refused = approveThenGate(repo);
  assertRefused(refused);
  assert.match(refused.output, DIFFERS);
});

test("the user's own attributes are ignored", (t) => {
  const repo = createRepository(t);
  const home = createDirectory(t);
  setVariable(t, "XDG_CONFIG_HOME", home);
  change(home, "git/attributes", "* filter=any\n");
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
});

test("the system's attributes are ignored", (t) => {
  const repo = createApproved(t);
  replaceGitCommand(t, "check-attr", '[ "$GIT_ATTR_NOSYSTEM" = 1 ] || { printf "code.txt\\0filter\\0any\\0"; exit 0; }');
  assertPasses(gate(repo));
});

test("a filter attribute that names no filter is accepted", (t) => {
  const repo = createRepository(t);
  change(repo, ".gitattributes", "code.txt filter\n");
  assertPasses(record(repo, "green", "true"));
});

test("a repository without an exclude file is hashed", (t) => {
  const repo = createRepository(t);
  fs.rmSync(path.join(repo, ".git/info"), { recursive: true });
  assertPasses(record(repo, "green", "true"));
});

test("no private directory is left behind, whether or not the run is refused", (t) => {
  const repo = createRepository(t);
  const temporary = createDirectory(t);
  setVariable(t, "TMPDIR", temporary);
  const listLeft = () => fs.readdirSync(temporary).filter((name) => name.startsWith("ledger-"));
  assertPasses(record(repo, "green", "true"));
  assert.deepEqual(listLeft(), []);
  change(repo, "lib/.git", "unseen");
  assertRefused(record(repo, "green", "true"));
  assert.deepEqual(listLeft(), []);
});

test("a tracked directory that cannot be listed is refused among ignored files too", (t) => {
  const repo = createRepository(t);
  change(repo, "log/a/kept.txt", "kept");
  commit(repo);
  change(repo, ".gitignore", "log/\n");
  assertPasses(record(repo, "green", "true"));
  fs.chmodSync(path.join(repo, "log/a"), 0o311);
  t.after(() => spawnSync("chmod", ["-R", "u+rwx", repo]));
  const refused = record(repo, "green", "true");
  assertRefused(refused);
  assert.match(refused.output, /log\/a cannot be read: EACCES/);
  spawnSync("chmod", ["-R", "u+rwx", repo]);
});

/** Git says nothing about these files, and puts them in no tree. */
const UNSEEN: [name: string, hide: (repo: string) => void, reason: RegExp][] = [
  ["a file in a directory that cannot be listed", (repo) => {
    change(repo, "lib/new.txt", "unseen");
    fs.chmodSync(path.join(repo, "lib"), 0o311);
  }, /lib cannot be read/],
  ["a tracked directory that cannot be listed", (repo) => {
    fs.chmodSync(path.join(repo, "src"), 0o311);
  }, /src cannot be read/],
  ["a directory named .git", (repo) => change(repo, "lib/.git/new.txt", "unseen"), /lib\/\.git\/new\.txt is in no tree/],
  ["a file named .git", (repo) => change(repo, "lib/.git", "unseen"), /lib\/\.git is in no tree/],
  ["a named pipe", (repo) => void spawnSync("mkfifo", [path.join(repo, "pipe")]), /pipe is in no tree/],
];

for (const [name, hide, reason] of UNSEEN) {
  test(`what git cannot add is refused: ${name}`, (t) => {
    const repo = createRepository(t);
    change(repo, "src/a", "1");
    commit(repo);
    recordRedThenGreen(repo);
    assertPasses(approveThenGate(repo));
    hide(repo);
    t.after(() => spawnSync("chmod", ["-R", "u+rwx", repo]));
    assertGateRefuses(repo, reason);
    assertRefused(record(repo, "green", CHECK));
    spawnSync("chmod", ["-R", "u+rwx", repo]);
  });
}

const IGNORE: [where: string, ignore: (repo: string, t: TestContext) => void][] = [
  ["info/exclude", (repo) => change(repo, ".git/info/exclude", "/ignored\n")],
  ["core.excludesFile", (repo) => {
    change(repo, ".git/patterns", "/ignored\n");
    git(repo, "config", "core.excludesFile", path.join(repo, ".git/patterns"));
  }],
  ["the user's ignore file", (_repo, t) => {
    const home = createDirectory(t);
    setVariable(t, "XDG_CONFIG_HOME", home);
    change(home, "git/ignore", "/ignored\n");
  }],
];

for (const [where, ignore] of IGNORE) {
  test(`what ${where} ignores is outside the tree, whatever it is`, (t) => {
    const repo = createApproved(t);
    change(repo, "ignored/new.txt", "unseen");
    change(repo, "ignored/.git", "unseen");
    spawnSync("mkfifo", [path.join(repo, "ignored/pipe")]);
    fs.chmodSync(path.join(repo, "ignored"), 0o311);
    t.after(() => spawnSync("chmod", ["-R", "u+rwx", repo]));
    assertRefused(gate(repo));
    ignore(repo, t);
    assertPasses(gate(repo));
    spawnSync("chmod", ["-R", "u+rwx", repo]);
  });
}

test("an ignored pipe, and a tracked file among ignored ones, do not stop a run", (t) => {
  const repo = createRepository(t);
  change(repo, "log/kept.txt", "kept");
  commit(repo);
  change(repo, ".gitignore", "pipe\nlog/\n:(glob)*\n");
  change(repo, "log/new.txt", "unseen");
  change(repo, ":(glob)a", "unseen");
  spawnSync("mkfifo", [path.join(repo, "pipe")]);
  recordRedThenGreen(repo);
  assertPasses(approveThenGate(repo));
  change(repo, "log/kept.txt", "changed");
  assertGateRefuses(repo, DIFFERS);
});

test("a directory whose name ends in white space keeps its name", (t) => {
  const repo = createRepository(t);
  const aside = path.join(createDirectory(t), "repo ");
  fs.cpSync(repo, aside, { recursive: true });
  for (const name of ["sub ", "sub\n"]) {
    fs.mkdirSync(path.join(aside, name));
    assertPasses(record(path.join(aside, name), "review", "true", "--verdict", "reject"));
    assert.ok(fs.readFileSync(ledgerFile(aside), "utf8").includes(`"cwd":${JSON.stringify(`${name}/`)}`));
  }
});

test("a run from a directory below the top lists every test file", (t) => {
  const repo = createRepository(t);
  change(repo, "test/a.test.sh", "exit 0\n");
  change(repo, "sub/b.txt", "b");
  commit(repo);
  assertPasses(record(path.join(repo, "sub"), "review", "true", "--verdict", "reject"));
  const stored = /"testFilesHash":"(\w+)"/.exec(fs.readFileSync(ledgerFile(repo), "utf8"))?.[1] ?? "";
  assert.match(fs.readFileSync(path.join(path.dirname(ledgerFile(repo)), "outputs", stored), "utf8"), /^\{"test\/a\.test\.sh":"100644 blob [0-9a-f]{40}"\}$/);
});

/** An error of the file system or of the command line is a refusal, not a stack trace. */
const FAULTS: [name: string, args: string[], damage: (repo: string) => void][] = [
  ["a ledger that cannot be written", ["run", "--actor", "a", "--ticket", "01", "--kind", "review", "--verdict", "reject", "--label", "l", "--", "true"], (repo) => fs.chmodSync(ledgerFile(repo), 0o400)],
  ["a ledger that is a directory", ["verify"], (repo) => {
    fs.rmSync(ledgerFile(repo));
    fs.mkdirSync(ledgerFile(repo));
  }],
  ["an unknown option", ["verify", "--unknown"], () => undefined],
  ["an option without its value", ["gate", "--ticket"], () => undefined],
];

for (const [name, args, damage] of FAULTS) {
  test(`${name} is refused without a stack trace`, (t) => {
    const repo = createApproved(t);
    damage(repo);
    const result = spawnSync(process.execPath, [LEDGER, ...args], { cwd: repo, encoding: "utf8" });
    const refused = { status: result.status, output: result.stdout + result.stderr };
    assertRefused(refused);
    assert.doesNotMatch(refused.output, /^ +at /m);
  });
}

for (const [name, code] of [["without a code", ""], ["with a code", "ERR_FAULT"]]) {
  test(`a fault of the tool ${name} is not shown as a refusal`, (t) => {
    const repo = createRepository(t);
    const preload = path.join(createDirectory(t), "fault.mjs");
    fs.writeFileSync(preload, `JSON.stringify = () => { throw Object.assign(new TypeError("a fault"), ${code === "" ? "{}" : `{ code: "${code}" }`}); };`);
    setVariable(t, "NODE_OPTIONS", `--import=${preload}`);
    const failed = record(repo, "green", "true");
    assert.equal(failed.status, 1);
    assert.doesNotMatch(failed.output, /refused:/);
    assert.match(failed.output, /TypeError.*a fault\n +at /);
  });
}
