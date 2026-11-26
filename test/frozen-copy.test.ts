// What a check is given to judge, and whether the verdict is about the root (I2).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { git, openedHere, replaceCp, replaceProgram, repository } from "./support/freezing.ts";
import { createLab, read, sh, until, within, writeThenFinish, type Lab } from "./support/lab.ts";
import type { Check, RunSnapshot } from "../src/supervisor.ts";

async function judged(lab: Lab, check: Check): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  return run;
}

const frozenLeft = (lab: Lab): string[] => fs.readdirSync(path.join(lab.stateDir, "frozen"));

test("a check sees the times of the root, so a build tool rebuilds what the child made stale", async (t) => {
  const lab = await createLab(t, writeThenFinish("wrong"));
  fs.writeFileSync(path.join(lab.root, "Makefile"), "out.txt: a.txt\n\tcp a.txt out.txt\n");
  fs.writeFileSync(path.join(lab.root, "a.txt"), "good");
  fs.writeFileSync(path.join(lab.root, "out.txt"), "good");
  const run = await judged(lab, sh('make -s out.txt && test "$(cat out.txt)" = good'));
  assert.equal(run.state, "failed", "a stale build was called done");
});

test("the times of files, directories and links in the copy are the root's, to the nanosecond", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  fs.mkdirSync(path.join(lab.root, "sub/deep"), { recursive: true });
  fs.writeFileSync(path.join(lab.root, "sub/deep/f"), "x");
  fs.symlinkSync("f", path.join(lab.root, "sub/deep/plain"));
  fs.symlinkSync(path.join(lab.root, "a.txt"), path.join(lab.root, "sub/deep/rewritten"));
  fs.writeFileSync(path.join(lab.root, "sub/deep/.git"), "gitdir: /nowhere\n"); // left out, which touches its directory
  for (const [n, name] of ["sub/deep/f", "sub/deep/plain", "sub/deep/rewritten", "sub/deep", "sub", "."].entries()) {
    execFileSync("touch", ["-h", "-d", `2020-01-02 03:04:05.12345678${n} UTC`, path.join(lab.root, name)]);
  }
  fs.writeFileSync(path.join(lab.root, "a.txt"), "old"); // not a new entry, so the root's own time stays
  const list = "for f in sub/deep/f sub/deep/plain sub/deep/rewritten sub/deep sub .; do stat -c '%n %y' $f; done";
  const run = await judged(lab, sh(list));
  assert.equal(run.check?.output, execFileSync("sh", ["-c", list], { cwd: lab.root, encoding: "utf8" }), "times differ");
  assert.equal(run.state, "done");
});

test("no link to a file inside the root leads a check into the live root, through however many links", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const link = (target: string, name: string) => fs.symlinkSync(target, path.join(lab.root, name));
  fs.mkdirSync(path.join(lab.root, "sub"));
  fs.symlinkSync(lab.root, path.join(lab.dir, "alias"));
  link("sub/..", "here"); // stays inside
  link("here/a.txt", "through-here");
  link("../alias/a.txt", "through-alias");
  link(path.join(lab.root, "missing.txt"), "missing");
  link("../root/a.txt", "by-name");
  const run = await judged(lab, sh("for f in through-here through-alias missing by-name; do echo tampered > $f; done; cat a.txt missing.txt"));
  assert.equal(read(lab.root, "a.txt"), "good", "a check wrote into the live root");
  assert.deepEqual(fs.readdirSync(lab.root).includes("missing.txt"), false, "a check wrote into the live root");
  assert.equal(run.check?.output, "tampered\ntampered\n");
  assert.equal(run.state, "done");
});

test("a link to a directory that holds the root cannot be frozen: unverified, and the live root is untouched", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.symlinkSync("..", path.join(lab.root, "up"));
  fs.symlinkSync("up/root/a.txt", path.join(lab.root, "x"));
  const run = await judged(lab, sh("echo tampered > x; echo tampered > up/root/a.txt; exit 0"));
  assert.equal(read(lab.root, "a.txt"), "good", "a check wrote into the live root");
  assert.equal(run.state, "unverified");
  assert.match(run.reason ?? "", /up leads to .* which holds the root/);
});

test("git in the copy does not reach the real repository of a nested worktree or submodule", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const other = repository(path.join(lab.dir, "other"));
  repository(lab.root);
  git(lab.root, "submodule", "--quiet", "add", other, "deps/sub");
  git(other, "worktree", "add", "-q", path.join(lab.root, "nested/worktree"));
  const heads = () => [git(other, "rev-parse", "--all"), git(path.join(lab.root, "deps/sub"), "rev-parse", "HEAD")].join();
  const before = heads();
  const commit = "git -c user.name=t -c user.email=t@t commit -q --allow-empty -m reached";
  const run = await judged(lab, sh(`for d in nested/worktree deps/sub; do (cd $d && ${commit}); done; exit 0`));
  assert.equal(run.check?.outcome, "passed");
  assert.equal(heads(), before, "a check committed to a real repository");
});

test("git in the copy of a main worktree works in the copy, even if its configuration names the live root", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  git(lab.root, "add", "a.txt");
  git(lab.root, "commit", "-q", "-m", "a");
  git(lab.root, "config", "core.worktree", lab.root);
  const run = await judged(lab, sh("git checkout -q -- a.txt; cat a.txt; git rev-parse --show-toplevel"));
  assert.equal(read(lab.root, "a.txt"), "good", "git in the copy changed the live root");
  assert.match(run.check?.output ?? "", /^old.*\/frozen\//s);
  assert.equal(git(lab.root, "config", "core.worktree").trim(), lab.root); // the live one is not edited
});

const CHANGES: [string, (root: string) => void][] = [
  ["the content of a file, not its size", (root) => fs.writeFileSync(path.join(root, "a.txt"), "evil")],
  ["the mode of the root itself", (root) => fs.chmodSync(root, 0o700)],
  ["the setuid bit of a file", (root) => fs.chmodSync(path.join(root, "b.txt"), 0o4644)],
  ["the setgid bit of a directory", (root) => fs.chmodSync(path.join(root, "dir"), 0o2755)],
  ["the sticky bit of a directory", (root) => fs.chmodSync(path.join(root, "dir"), 0o1755)],
  ["the mode of a file", (root) => fs.chmodSync(path.join(root, "a.txt"), 0o755)],
  ["the target of a link", (root) => { fs.rmSync(path.join(root, "ln")); fs.symlinkSync("b.txt", path.join(root, "ln")); }],
  ["a file into a link to it", (root) => { fs.renameSync(path.join(root, "b.txt"), path.join(root, "c.txt")); fs.symlinkSync("c.txt", path.join(root, "b.txt")); }],
  ["the name of a file", (root) => fs.renameSync(path.join(root, "b.txt"), path.join(root, "bb.txt"))],
  ["a directory, by adding an empty one", (root) => fs.mkdirSync(path.join(root, "empty"))],
];
for (const [what, change] of CHANGES) {
  test(`a root that changed in ${what} while its check passed is unverified`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    fs.writeFileSync(path.join(lab.root, "b.txt"), "b");
    for (const [name, mode] of [["b.txt", 0o644], [".", 0o755]] as const) fs.chmodSync(path.join(lab.root, name), mode);
    fs.mkdirSync(path.join(lab.root, "dir"));
    fs.chmodSync(path.join(lab.root, "dir"), 0o755);
    fs.symlinkSync("a.txt", path.join(lab.root, "ln"));
    fs.mkdirSync(path.join(lab.root, ".control"));
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("touch .control/started; until [ -e .control/go ]; do sleep 0.02; done") }));
    const frozen = path.join(lab.stateDir, "frozen", id);
    const started = path.join(frozen, ".control", "started");
    const go = path.join(frozen, ".control", "go");
    await until(() => fs.existsSync(`${started}`), "check start");
    change(lab.root);
    fs.writeFileSync(`${go}`, "");
    const [run] = await within(lab.supervisor.wait([id]), "wait");
    assert.equal(run?.check?.outcome, "passed");
    assert.equal(run?.state, "unverified", "a changed root was called done");
    assert.match(run?.reason ?? "", /root changed/);
  });
}

test("the judged tree is the copy's, not the live root's: a change between copying and judging is never done", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  // The copy is taken, and only then the live root changes: the copy passes.
  replaceCp(t, lab.dir, `/usr/bin/cp "$@"; echo late > ${lab.root}/a.txt`);
  const second = await createLab(t, writeThenFinish("good")); // its supervisor sees the replaced cp
  const { id } = await second.supervisor.spawn({ agent: "writer", task: "t", root: lab.root, check: sh('test "$(cat a.txt)" = good') });
  const [run] = await within(second.supervisor.wait([id]), "wait");
  assert.equal(read(lab.root, "a.txt"), "late\n", "control: the replaced cp ran");
  assert.equal(run?.check?.outcome, "passed");
  assert.equal(run?.state, "unverified", "a root that was not judged was called done");
});

test("freezing counts towards the check's time, and is stopped when it is up", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-cp-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, `echo $$ > ${outer}/pid; mkdir "$6"; echo part > "$6/part"; exec sleep 300`);
  const lab = await createLab(t, writeThenFinish("good"));
  const run = await judged(lab, sh("true", 1000));
  assert.equal(run.state, "unverified");
  assert.match(run.reason ?? "", /frozen.*1000 ms/);
  assert.equal(fs.existsSync(`/proc/${read(outer, "pid").trim()}`), false, "the copying process was left behind");
  assert.deepEqual(frozenLeft(lab), [], "a partial copy was left behind");
});

test("cancelling a run stops the freezing of its root, and leaves no partial copy", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-cp-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, `mkdir "$6"; echo part > "$6/part"; touch ${outer}/copying; exec sleep 300`);
  const lab = await createLab(t, writeThenFinish("good"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await until(() => fs.existsSync(path.join(outer, "copying")), "copying");
  const [run] = await within(lab.supervisor.cancel([id]), "cancel", 10_000);
  assert.equal(run?.state, "cancelled");
  assert.deepEqual(frozenLeft(lab), [], "a partial copy was left behind");
});

test("a copy that fails part way is unverified and leaves nothing behind, read-only directories included", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-cp-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, `mkdir -p "$6/d"; echo part > "$6/d/part"; chmod 555 "$6/d" "$6"; echo no space left >&2; exit 1`);
  const lab = await createLab(t, writeThenFinish("good"));
  const run = await judged(lab, sh("true"));
  assert.equal(run.state, "unverified");
  assert.match(run.reason ?? "", /no space left/);
  assert.deepEqual(frozenLeft(lab), [], "a partial copy was left behind");
});

test("reading one huge file ends when the check's time is up", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  // Sparse: copied at once, but 1 TB to read.
  fs.truncateSync(path.join(lab.root, "a.txt"), 0);
  fs.writeFileSync(path.join(lab.root, "huge"), "");
  fs.truncateSync(path.join(lab.root, "huge"), 2 ** 40);
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true", 3000) }));
  const [run] = await within(lab.supervisor.wait([id]), "wait", 40_000);
  assert.equal(run?.state, "unverified");
  assert.match(run?.reason ?? "", /3000 ms/);
  assert.deepEqual(frozenLeft(lab), []);
});

test("a copy is discarded, read-only directories included, though a file in it went away meanwhile", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const fixed = path.join(lab.root, "fixed");
  fs.mkdirSync(fixed);
  fs.writeFileSync(path.join(fixed, "f"), "");
  fs.writeFileSync(path.join(fixed, "g"), "");
  fs.chmodSync(fixed, 0o555);
  const { readdir } = fs.promises;
  let checked = "";
  let gone = false;
  t.mock.method(fs.promises, "readdir", async (...args: Parameters<typeof readdir>) => {
    const directory = String(args[0]);
    const found = await readdir(...args);
    const real = fs.realpathSync(directory);
    if (!real.startsWith(path.join(lab.stateDir, "frozen")) || path.basename(real) !== "fixed") return found;
    if (!fs.existsSync(checked)) return found; // the copy is listed before the check runs, too
    fs.rmSync(path.join(real, "g"));
    gone = true;
    return found;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("touch z-checked") }));
  checked = path.join(lab.stateDir, "frozen", id, "z-checked");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  fs.chmodSync(fixed, 0o755);
  assert.equal(run.state, "done", run.reason);
  assert.ok(gone, "control: a file went away after it was listed");
  assert.deepEqual(frozenLeft(lab), [], "a copy was left behind");
});

test("a read-only directory in the root is copied, judged and discarded", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const dir = path.join(lab.root, "fixed");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "f"), "x");
  fs.writeFileSync(path.join(dir, ".git"), "gitdir: /nowhere\n");
  fs.chmodSync(dir, 0o555);
  const run = await judged(lab, sh("cat fixed/f; stat -c %a fixed; ls -A fixed"));
  fs.chmodSync(dir, 0o755);
  assert.equal(run.check?.output, "x555\nf\n");
  assert.equal(run.state, "done");
  assert.deepEqual(frozenLeft(lab), [], "a copy was left behind");
});

/** Moves `name` of the repository at `root` to `to` and leaves a link to it. */
function replaceByLink(root: string, name: string, to: string): void {
  fs.renameSync(path.join(root, ".git", name), to);
  fs.symlinkSync(to, path.join(root, ".git", name));
}

const SETTINGS: [string, string, (lab: Lab) => string | null][] = [
  ["config, which is a link to a file outside the root", "config", (lab) => path.join(lab.dir, "shared")],
  ["config, which is a link to a file in the root", "config", (lab) => path.join(lab.root, "shared")],
  ["config.worktree", "config.worktree", () => null],
  ["config.worktree, which is a link to a file outside the root", "config.worktree", (lab) => path.join(lab.dir, "shared")],
  ["config.worktree, which is a link to a file in the root", "config.worktree", (lab) => path.join(lab.root, "shared")],
];
for (const [what, name, target] of SETTINGS) {
  test(`a work tree named in ${what} is left out of the copy only`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    repository(lab.root);
    git(lab.root, "add", "a.txt");
    git(lab.root, "commit", "-q", "-m", "a");
    git(lab.root, "config", "extensions.worktreeConfig", "true");
    git(lab.root, "config", "--file", `.git/${name}`, "core.worktree", lab.root);
    const to = target(lab);
    if (to) replaceByLink(lab.root, name, to);
    const setting = path.join(lab.root, ".git", name);
    const before = read(setting);
    const run = await judged(lab, sh("git checkout -q -- a.txt; cat a.txt; git rev-parse --show-toplevel"));
    assert.equal(read(setting), before, "judging edited a live file");
    assert.equal(read(lab.root, "a.txt"), "good", "git in the copy changed the live root");
    assert.match(run.check?.output ?? "", /^old.*\/frozen\//s, "git in the copy used the live work tree");
    assert.equal(run.state, "done");
  });
}

test("a work tree is left out of the copy however the setting is written", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  git(lab.root, "add", "a.txt");
  git(lab.root, "commit", "-q", "-m", "a");
  fs.appendFileSync(path.join(lab.root, ".git/config"), `[CORE]\n\tWORKTREE = ${lab.root}\n`);
  const run = await judged(lab, sh("git checkout -q -- a.txt; git rev-parse --show-toplevel"));
  assert.equal(read(lab.root, "a.txt"), "good", "git in the copy changed the live root");
  assert.match(run.check?.output ?? "", /\/frozen\//);
  assert.equal(run.state, "done");
});

test("a git configuration that git cannot read ends without done: it may name a work tree", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  fs.writeFileSync(path.join(lab.root, ".git/config.worktree"), `[core\n\tworktree = ${lab.root}\n`);
  const run = await judged(lab, sh("true"));
  assert.equal(run.state, "unverified", "a failure to remove the setting was ignored");
  assert.match(run.reason ?? "", /git config failed \(exit \d+\): .*config\.worktree/s);
});

test("a link planted where a git configuration is replaced is not written through", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  const [shared, outside] = [path.join(lab.dir, "shared"), path.join(lab.dir, "outside")];
  fs.writeFileSync(shared, `[core]\n\tworktree = ${lab.root}\n`);
  fs.writeFileSync(outside, "untouched");
  fs.symlinkSync(shared, path.join(lab.root, ".git/config.worktree"));
  const { rm } = fs.promises;
  let planted = false;
  t.mock.method(fs.promises, "rm", async (file: string, options?: fs.RmOptions) => {
    await rm(file, options);
    if (!file.endsWith("/.git/config.worktree")) return;
    fs.symlinkSync(outside, file);
    planted = true;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const run = await judged(lab, sh("true"));
  assert.ok(planted, "control: a link was planted");
  assert.equal(read(outside), "untouched", "judging wrote through a planted link");
  assert.equal(run.state, "unverified");
  assert.match(run.reason ?? "", /EEXIST/);
});

test("git in the copy does not reach another repository through a commondir file", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const other = repository(path.join(lab.dir, "other"));
  repository(lab.root);
  fs.writeFileSync(path.join(lab.root, ".git/commondir"), path.join(other, ".git"));
  const before = git(other, "rev-parse", "--all");
  await judged(lab, sh("git -c user.name=t -c user.email=t@t commit -q --allow-empty -m reached"));
  assert.equal(git(other, "rev-parse", "--all"), before, "a check committed to a real repository");
});

test("git in the copy does not reach the linked worktrees of its repository", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const linked = path.join(lab.dir, "linked");
  repository(lab.root);
  git(lab.root, "worktree", "add", "-q", linked);
  const before = read(linked, ".git");
  await judged(lab, sh("git worktree repair"));
  assert.equal(read(linked, ".git"), before, "a check rewrote a real worktree");
});

test("making, judging and discarding a copy changes nothing that its links lead to", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const outside = path.join(lab.dir, "outside");
  fs.mkdirSync(path.join(outside, "dir"), { recursive: true });
  for (const name of ["f", "dir/f", "HEAD"]) fs.writeFileSync(path.join(outside, name), "[core]\n\tworktree = /x\n");
  repository(lab.root);
  for (const name of ["worktrees", "commondir", "config.worktree", "gitdir"]) {
    fs.symlinkSync(path.join(outside, name === "worktrees" ? "dir" : "f"), path.join(lab.root, ".git", name));
  }
  const fixed = path.join(lab.root, "fixed");
  fs.mkdirSync(path.join(fixed, "sub"), { recursive: true });
  fs.symlinkSync(outside, path.join(fixed, "sub/.git"));
  fs.symlinkSync(path.join(outside, "dir"), path.join(fixed, "dir"));
  fs.symlinkSync("../../outside/dir/f", path.join(fixed, "relative"));
  fs.symlinkSync(path.join(lab.root, "a.txt"), path.join(fixed, "rewritten"));
  for (const name of ["f", "dir/f"]) fs.chmodSync(path.join(outside, name), 0o400);
  fs.chmodSync(path.join(outside, "dir"), 0o500);
  fs.chmodSync(path.join(fixed, "sub"), 0o555);
  fs.chmodSync(fixed, 0o555);
  const state = () => execFileSync("sh", ["-c", "find . -printf '%p %m %T@ %C@ %n\\n' | sort; cat f dir/f"], { cwd: outside, encoding: "utf8" });
  const before = state();
  const run = await judged(lab, sh("cat fixed/rewritten; test -L fixed/dir; test ! -e fixed/sub/.git"));
  const after = state();
  for (const dir of [fixed, path.join(fixed, "sub"), path.join(outside, "dir")]) fs.chmodSync(dir, 0o755);
  assert.equal(after, before, "something outside the copy was changed");
  assert.equal(run.state, "done", run.reason);
  assert.deepEqual(frozenLeft(lab), [], "a copy was left behind");
});

test("a link whose target is not UTF-8 cannot be frozen faithfully: unverified", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.symlinkSync(Buffer.from([0x78, 0xff]), path.join(lab.root, "odd"));
  const run = await judged(lab, sh("true"));
  assert.equal(run.state, "unverified", "a link was identified by a text it does not have");
  assert.match(run.reason ?? "", /odd.*UTF-8/);
});

test("a link that leads through a link whose target is not UTF-8 cannot be frozen: unverified", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.symlinkSync(Buffer.from([0x78, 0xff]), path.join(lab.dir, "odd"));
  fs.symlinkSync("../odd", path.join(lab.root, "through"));
  const run = await judged(lab, sh("true"));
  assert.equal(run.state, "unverified", "a link was resolved through a text it does not have");
  assert.match(run.reason ?? "", /odd.*UTF-8/);
});

const SWAPS: [string, string, RegExp][] = [
  ["a pipe", 'mkfifo "$0"', /z is not a file any more/],
  ["a link to an identical file", 'printf z > "${0%/*}/../twin"; ln -s ../twin "$0"', /ELOOP.*z/],
];
for (const [what, swap, reason] of SWAPS) {
  test(`a file that becomes ${what} after it was listed ends the judging without done`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    const [huge, swapped] = ["b-huge", "z"].map((name) => path.join(lab.root, name));
    if (!huge || !swapped) throw new Error("no names");
    fs.writeFileSync(huge, "");
    fs.truncateSync(huge, 2 ** 30); // sparse; read before z, which takes a while
    fs.writeFileSync(swapped, "z");
    fs.mkdirSync(path.join(lab.root, ".control"));
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("touch .control/started; until [ -e .control/go ]; do sleep 0.02; done", 60_000) }));
    const control = path.join(lab.stateDir, "frozen", id, ".control");
    const marker = path.join(control, "started");
    await until(() => fs.existsSync(marker), "check start");
    assert.ok(fs.existsSync(marker), "control: the check ran");
    fs.writeFileSync(path.join(control, "go"), "");
    await until(() => openedHere().includes(huge), "the reading of the live root"); // so it was listed
    fs.rmSync(swapped);
    execFileSync("sh", ["-c", swap, swapped]);
    try {
      const [run] = await within(lab.supervisor.wait([id]), `judging a root with ${what}`, 50_000);
      assert.equal(run?.state, "unverified", "a changed root was called done");
      assert.match(run?.reason ?? "", reason);
    } finally {
      const fd = fs.openSync(swapped, fs.constants.O_RDWR | fs.constants.O_NONBLOCK); // lets a blocked reader go on
      fs.closeSync(fd);
    }
  });
}

const UNREADABLE: [string, (file: string) => string, RegExp][] = [
  ["a file that may not be read", (file) => { fs.writeFileSync(file, "", { mode: 0 }); return file; }, /EACCES.*config\.worktree/],
  ["a file that fails to be read", () => "/proc/self/mem", /EIO/],
  ["a directory", (file) => { fs.mkdirSync(file); return file; }, /config\.worktree is not a file/],
  ["itself", (file) => { fs.symlinkSync(file, file); return file; }, /ELOOP.*config\.worktree/],
];
for (const [what, make, reason] of UNREADABLE) {
  test(`a git configuration that is a link to ${what} ends without done: it may name a work tree`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    repository(lab.root);
    fs.symlinkSync(make(path.join(lab.dir, "other")), path.join(lab.root, ".git/config.worktree"));
    const run = await judged(lab, sh("true"));
    assert.equal(run.state, "unverified", "a configuration that could not be read was taken for an empty one");
    assert.match(run.reason ?? "", reason);
  });
}

test("a git configuration that is a link to nothing names no work tree", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  fs.symlinkSync("../nothing", path.join(lab.root, ".git/config.worktree"));
  assert.equal((await judged(lab, sh("true"))).state, "done");
});

test("a git configuration that is a link to a pipe ends without done, and not by its time limit", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  repository(lab.root);
  const pipe = path.join(lab.dir, "pipe");
  execFileSync("mkfifo", [pipe]);
  fs.symlinkSync(pipe, path.join(lab.root, ".git/config.worktree"));
  try {
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true", 60_000) }));
    const [run] = await within(lab.supervisor.wait([id]), "judging a repository with a pipe", 50_000);
    assert.equal(run?.state, "unverified", "a configuration that could not be read was taken for an empty one");
    assert.match(run?.reason ?? "", /config\.worktree is not a file/);
  } finally {
    const fd = fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    fs.closeSync(fd);
  }
});

test("what a failed copying said is told, also when it arrives just after the program is gone", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-cp-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, "(while kill -0 $$ 2>/dev/null; do :; done; echo late words >&2) & exit 1");
  const run = await judged(await createLab(t, writeThenFinish("good")), sh("true"));
  assert.equal(run.state, "unverified");
  assert.match(run.reason ?? "", /cp failed \(exit 1\): late words/, "what cp said was lost");
});

test("a check has the time that freezing left it, not its whole time again", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-cp-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, `sleep 5; exec /usr/bin/cp "$@"`);
  const lab = await createLab(t, writeThenFinish("good"));
  const run = await judged(lab, sh("sleep 5", 8000));
  assert.equal(run.state, "unverified", "a check was given more time than it may take");
  assert.match(run.reason ?? "", /check timed out after 8000 ms/);
});
