// The check as a process: its environment, what it leaves behind, and what is kept of its output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { claimingPi } from "./support/fake-pi.ts";
import { createLab, read, sh, within, writeThenFinish, type Lab } from "./support/lab.ts";
import type { RunSnapshot } from "../src/supervisor.ts";

const claiming = (t: TestContext, wantedEnv?: Record<string, string>) =>
  createLab(t, () => ({ hang: true }), { pi: claimingPi(t), ...(wantedEnv ? { wantedEnv } : {}) });

async function judged(lab: Lab, script: string, timeoutMs = 30_000): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(script, timeoutMs) }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  return run;
}

test("a check gets nothing of the environment that the child was given", async (t) => {
  const run = await judged(await claiming(t, { WANTED: "secret" }), `test -n "$PATH" && test -z "\${WANTED+x}"`);
  assert.equal(run.state, "done", "the check saw the child's environment");
});

test("a check can write its frozen copy but cannot write the live root by absolute path", async (t) => {
  const lab = await claiming(t);
  const liveFile = path.join(lab.root, "a.txt");
  const script = `printf frozen > check-control || exit 42; if printf escaped > ${JSON.stringify(liveFile)}; then exit 43; else exit 0; fi`;
  const run = await judged(lab, script);
  assert.equal(run.state, "done", "absolute live root was writable by the check");
  assert.equal(read(lab.root, "a.txt"), "old", "the live root changed during the check");
});

test("a check cannot write through git configuration, metadata links, bare repos or paths back to the live root", async (t) => {
  const lab = await claiming(t);
  execFileSync("git", ["init", "-q", lab.root]);
  const gitDir = path.join(lab.root, ".git");
  const external = path.join(lab.dir, "external");
  const hooks = path.join(external, "hooks");
  const includeFile = path.join(external, "included.config");
  const moduleWorktree = path.join(external, "module-worktree");
  const bareRepo = path.join(lab.dir, "bare.git");
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(moduleWorktree, { recursive: true });
  fs.writeFileSync(path.join(hooks, "pre-commit"), "old");
  fs.writeFileSync(includeFile, "old");
  fs.writeFileSync(path.join(moduleWorktree, "file"), "old");
  execFileSync("git", ["init", "--bare", "-q", bareRepo]);
  execFileSync("git", ["-C", lab.root, "config", "--local", "core.hooksPath", hooks]);
  execFileSync("git", ["-C", lab.root, "config", "--local", "--add", "include.path", includeFile]);
  fs.writeFileSync(path.join(gitDir, "objects/info/alternates"), `${path.join(bareRepo, "objects")}\n`);
  fs.symlinkSync(external, path.join(gitDir, "objects/escape"));
  const moduleConfig = path.join(gitDir, "modules/child/config");
  fs.mkdirSync(path.dirname(moduleConfig), { recursive: true });
  fs.writeFileSync(moduleConfig, `[core]\n\tworktree = ${moduleWorktree}\n`);
  const pathBackToRoot = path.join(lab.dir, "back-to-root");
  fs.symlinkSync(lab.root, pathBackToRoot);
  const outsideObject = path.join(external, "object");
  fs.writeFileSync(outsideObject, "old");
  const targets = [
    path.join(lab.root, "a.txt"),
    path.join(hooks, "pre-commit"),
    includeFile,
    path.join(gitDir, "objects/escape/object"),
    path.join(moduleWorktree, "file"),
    path.join(bareRepo, "HEAD"),
    path.join(pathBackToRoot, "a.txt"),
    outsideObject,
  ];
  const attempts = targets.map((target) => `if printf escaped > ${JSON.stringify(target)} 2>/dev/null; then exit 43; fi`).join("; ");
  const run = await judged(lab, `printf frozen > check-control || exit 42; ${attempts}; exit 0`);
  assert.equal(run.state, "done", "a filesystem escape remained writable by the check");
  assert.equal(read(lab.root, "a.txt"), "old", "a Git path changed the live root");
});

test("git, run by a check, finds no repository above the frozen copy", async (t) => {
  const lab = await claiming(t);
  execFileSync("git", ["init", "-q", lab.dir]);
  execFileSync("git", ["rev-parse", "--git-dir"], { cwd: lab.root }); // control: above the root there is one
  assert.equal((await judged(lab, "! git rev-parse --git-dir")).state, "done", "git found a repository above the copy");
});

test("what a check started in the background is ended with it", async (t) => {
  const lab = await claiming(t);
  assert.equal((await judged(lab, "sleep 300 >/dev/null 2>&1 & exit 0")).state, "done");
  assert.deepEqual(lab.processes(), [], "a process of the check survived");
});

test("what an uncontained check started in the background is ended with its process group", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), {
    pi: claimingPi(t),
    containment: { bwrapPath: "/missing/bwrap", allowUncontained: true },
  });
  assert.equal((await judged(lab, "sleep 300 >/dev/null 2>&1 & exit 0")).state, "done");
  assert.deepEqual(lab.processes(), [], "a process of the uncontained check survived");
});

test("a check's result does not wait for a process that escaped it and holds its output open", async (t) => {
  const lab = await claiming(t);
  const started = Date.now();
  const run = await judged(lab, `setsid sh -c 'exec sleep 20' & child=$!; while ! kill -0 "$child" 2>/dev/null; do :; done; echo child=$child; exit 0`, 15_000);
  assert.equal(run.state, "done");
  assert.ok(Date.now() - started < 10_000, "the result waited for an escaped process");
  assert.match(run.check?.output ?? "", /child=\d+/, "positive control: the escaped process started");
  assert.deepEqual(lab.processes(), [], "an escaped check process survived its result");
});

test("an escaped check process cannot write or output after its check exits", async (t) => {
  const lab = await claiming(t);
  const started = "check-child-started";
  const { check } = await judged(lab, `setsid sh -c 'touch "$2"; while kill -0 "$1" 2>/dev/null; do :; done; echo late' sh "$$" ${started} & while ! test -e ${started}; do :; done; exit 1`);
  assert.equal(check?.outcome, "failed");
  assert.doesNotMatch(check?.output ?? "", /late/, "a process of the check ran after the check exited");
  assert.deepEqual(lab.processes(), [], "an escaped check process survived its result");
});

test("a process left by a check cannot write after the check exits", async (t) => {
  const lab = await claiming(t);
  const started = "check-child-started";
  const run = await judged(lab, `sh -c 'touch "$2"; while kill -0 "$1" 2>/dev/null; do :; done; sleep 0.3; echo late' sh "$$" ${started} & while ! test -e ${started}; do :; done`);
  assert.equal(run.state, "done");
  assert.doesNotMatch(run.check?.output ?? "", /late/, "a process of the check went on after it");
  assert.deepEqual(lab.processes(), [], "a process of the check survived");
});

test("a character that arrives in pieces, between words on the other stream, is read as it was written", async (t) => {
  const { check } = await judged(await claiming(t), "printf '\\303'; sleep 0.2; printf x >&2; sleep 0.2; printf '\\251'; exit 1");
  assert.equal([...(check?.output ?? "")].sort().join(""), "x\u00e9", "output was not read as it was written");
});

test("of a check's output the last 64 KiB are kept", async (t) => {
  const { check } = await judged(await claiming(t), "yes x | head -c 1000000; echo the end; exit 1");
  if (check?.outcome !== "failed") throw new Error(`the check ended ${check?.outcome}`);
  assert.match(check.output, /the end\n$/);
  assert.equal(check.output.length, 65_536, "more output was kept than is bounded");
});

test("a check whose shell may not execute its command is unverified, never failed", async (t) => {
  const run = await judged(await claiming(t), "/etc/hostname"); // exit 126
  assert.equal(run.state, "unverified", "a command that could not run was called a failed check");
});

test("a blocked claim is judged, and a passing check makes it done", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "e" }]] }));
  const run = await judged(lab, "touch judged && test -f judged");
  assert.equal(run.state, "done");
  assert.equal(run.claim?.status, "blocked");
  assert.equal(run.check?.outcome, "passed");
  assert.equal(fs.existsSync(path.join(lab.root, "judged")), false, "the check wrote outside its frozen copy");
});

test("a run whose check waits for another's can be cancelled", async (t) => {
  const lab = await claiming(t);
  const marker = path.join(lab.dir, "judged");
  const judging = async (script: string) => {
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(script) }));
    while (lab.supervisor.check(id).state !== "judging") await new Promise((resolve) => setTimeout(resolve, 20));
    return id;
  };
  const first = await judging("sleep 60");
  const second = await judging(`touch ${marker}`);
  const [run] = await within(lab.supervisor.cancel([second]), "cancelling a queued check", 5000);
  assert.equal(run?.state, "cancelled");
  assert.equal(lab.supervisor.check(first).state, "judging");
  assert.equal(fs.existsSync(marker), false);
  await lab.supervisor.cancel([first]);
});

test("pi is given nothing but the assignment: no extensions, context files, project settings or sessions of others", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const agentDir = path.join(lab.dir, "agent");
  fs.mkdirSync(path.join(agentDir, "extensions"));
  fs.writeFileSync(
    path.join(agentDir, "extensions/mark.ts"),
    `import fs from "node:fs"; export default () => fs.writeFileSync(${JSON.stringify(path.join(lab.dir, "loaded"))}, "");`,
  );
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  fs.writeFileSync(path.join(lab.root, "AGENTS.md"), "CONTEXT-MARKER");
  fs.mkdirSync(path.join(lab.root, ".pi"));
  fs.writeFileSync(path.join(lab.root, ".pi/SYSTEM.md"), "PROJECT-MARKER");
  assert.equal((await judged(lab, "true")).state, "done");
  assert.equal(fs.existsSync(path.join(lab.dir, "loaded")), false, "an extension was loaded");
  assert.doesNotMatch(JSON.stringify(lab.provider.requests), /CONTEXT-MARKER/, "a context file was read");
  assert.doesNotMatch(JSON.stringify(lab.provider.requests), /PROJECT-MARKER/, "a project's settings were trusted");
  assert.equal(fs.existsSync(path.join(agentDir, "sessions")), false, "a session was saved");
});
