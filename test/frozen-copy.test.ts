// What a check is given to judge, and whether the verdict is about the root (I2).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createLab, read, sh, until, within, writeThenFinish, type Lab } from "./support/lab.ts";
import type { Check, RunSnapshot } from "../src/supervisor.ts";

async function judged(lab: Lab, check: Check): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  return run;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });

function repository(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "empty");
  return dir;
}

/** Replaces the `cp` found in PATH by `script`; "$@" are its arguments and /usr/bin/cp the real one. */
function replaceCp(t: TestContext, dir: string, script: string): void {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "cp"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => { process.env.PATH = before; });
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
    fs.symlinkSync("a.txt", path.join(lab.root, "ln"));
    const [started, go] = ["started", "go"].map((name) => path.join(lab.dir, name));
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(`touch ${started}; until [ -e ${go} ]; do sleep 0.02; done`) }));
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
