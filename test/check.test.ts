import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, read, sh, until, within, writeThenFinish } from "./support/lab.ts";

test("a passing check makes the run done", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh('test "$(cat a.txt)" = good && echo looks right') }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.check?.outcome, "passed");
  assert.equal(run?.check?.exitCode, 0);
  assert.equal(run?.check?.output, "looks right\n");
});

test("an explicitly allowed uncontained check runs without bwrap", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"), {
    containment: { bwrapPath: "/missing/bwrap", allowUncontained: true },
  });
  const marker = path.join(lab.dir, "uncontained-check-ran");
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ check: sh(`test "$(cat a.txt)" = good && printf ran > ${JSON.stringify(marker)}`) }),
  );
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.check?.outcome, "passed");
  assert.equal(fs.readFileSync(marker, "utf8"), "ran", "the check did not run uncontained");
});

test("an uncontained check wrapper never sends kill(-1)", async (t) => {
  const sentinel = spawn("sleep", ["300"], { stdio: "ignore" });
  t.after(() => { try { sentinel.kill("SIGKILL"); } catch { /* it already exited */ } });
  await new Promise<void>((resolve, reject) => {
    sentinel.once("spawn", resolve);
    sentinel.once("error", reject);
  });
  const sentinelPid = sentinel.pid;
  if (sentinelPid === undefined || sentinelPid < 1) throw new Error("the sentinel has no process id");
  process.kill(sentinelPid, 0); // positive control: this unrelated process is alive
  const lab = await createLab(t, writeThenFinish("good"), {
    containment: { bwrapPath: "/missing/bwrap", allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.check?.outcome, "passed");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.doesNotThrow(() => process.kill(sentinelPid, 0), "the uncontained wrapper signalled an unrelated process");
});

test("a failing check never gives done, whatever the child claims", async (t) => {
  const lab = await createLab(t, writeThenFinish("wrong"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh('test "$(cat a.txt)" = good || { echo bad content >&2; exit 3; }') }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.claim?.status, "done");
  assert.equal(run?.state, "failed");
  assert.equal(run?.check?.outcome, "failed");
  assert.equal(run?.check?.exitCode, 3);
  assert.equal(run?.check?.output, "bad content\n");
});

test("judging leaves the root unchanged, even when the check writes where it runs", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ check: sh("echo tampered > a.txt; mkdir out; echo built > out/new.txt") }),
  );
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(read(lab.root, "a.txt"), "good");
  assert.deepEqual(fs.readdirSync(lab.root), ["a.txt"]);
});

test("the check judges a frozen copy: a change to the root while it runs is not seen, and is never called done", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.mkdirSync(path.join(lab.root, ".control"));
  const script = `touch .control/started; until [ -e .control/go ]; do sleep 0.02; done; cat a.txt; ls; test "$(cat a.txt)" = good`;
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(script) }));
  const frozen = path.join(lab.stateDir, "frozen", id);
  const started = path.join(frozen, ".control", "started");
  const go = path.join(frozen, ".control", "go");
  await until(() => fs.existsSync(started), "check start");
  fs.writeFileSync(path.join(lab.root, "a.txt"), "changed later");
  fs.writeFileSync(path.join(lab.root, "late.txt"), "late");
  fs.writeFileSync(go, "");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  // The copy was judged, and it passed.
  assert.equal(run?.check?.outcome, "passed");
  assert.equal(run?.check?.output, "gooda.txt\n");
  // But the root is no longer what was judged (I2).
  assert.equal(run?.state, "unverified");
  assert.match(run?.reason ?? "", /root changed/);
});

test("a link in the frozen copy that names a file of the root names the copy's, and links out of the root still resolve", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.symlinkSync(path.join(lab.root, "a.txt"), path.join(lab.root, "inside"));
  fs.writeFileSync(path.join(lab.dir, "shared.txt"), "shared");
  fs.symlinkSync("../shared.txt", path.join(lab.root, "outside"));
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ check: sh("cat inside outside; echo tampered > inside; cat a.txt") }),
  );
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.check?.output, "goodsharedtampered\n");
  assert.equal(read(lab.root, "a.txt"), "good");
  assert.equal(run?.state, "done");
});

test("git, run in the copy of a linked worktree, finds no repository", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const repo = path.join(lab.dir, "repo");
  const worktree = path.join(lab.dir, "worktree");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "empty");
  git(repo, "worktree", "add", "-q", worktree);
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ root: worktree, check: sh("git add -A && echo reached a repository; exit 0") }),
  );
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.doesNotMatch(run?.check?.output ?? "", /reached/);
  assert.equal(git(worktree, "status", "--porcelain"), "?? a.txt\n"); // not staged
});

test("a tree that cannot be copied faithfully is unverified, not failed", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  execFileSync("mkfifo", [path.join(lab.root, "pipe")]);
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "unverified");
  assert.match(run?.reason ?? "", /pipe/);
});

test("a check that times out is unverified, never failed, and nothing it started survives", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const marker = `pi-subagents-check-descendant-${path.basename(lab.dir)}`;
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ check: sh(`bash -c 'exec -a "$1" sleep 300' child ${marker} & echo partial; wait`, 3000) }),
  );
  const markedProcesses = () => fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((name) => {
    try { return fs.readFileSync(`/proc/${name}/cmdline`, "utf8").includes(marker); } catch { return false; }
  });
  await until(() => markedProcesses().length > 0, "positive control: the check's descendant is alive");
  assert.ok(markedProcesses().length > 0, "positive control: the check's descendant is alive");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "unverified");
  assert.equal(run?.check?.outcome, "unavailable");
  assert.equal(run?.check?.output, "partial\n");
  assert.match(run?.reason ?? "", /timed out after 3000 ms/);
  await until(() => markedProcesses().length === 0, "the check's descendant to be gone", 10_000);
});

const FAULTS: [string, string[]][] = [
  ["does not exist", ["/nonexistent/check"]],
  ["is not executable", ["/etc/hostname"]],
  ["is not found by its shell", ["sh", "-c", "no-such-command-here"]],
  ["is killed by a signal", ["sh", "-c", "kill -9 $$"]],
];
for (const [why, command] of FAULTS) {
  test(`a check that ${why} is unverified, never failed`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command } }));
    const [run] = await within(lab.supervisor.wait([id]), "wait");
    assert.equal(run?.state, "unverified", JSON.stringify(run));
    assert.equal(run?.check?.outcome, "unavailable");
    assert.ok(run?.reason);
  });
}
