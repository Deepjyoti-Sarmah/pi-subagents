import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createLab, gate, read, sh, within } from "./support/lab.ts";
import { journalFile } from "./support/journal.ts";

test("a child cannot weaken the check by editing its script in the default scope", async (t) => {
  // Requests are counted per run: a failed check is followed by repair requests in the same run.
  let runIndex = -1;
  let step = 0;
  const lab = await createLab(t, ({ messages }) => {
    if (messages.length === 2) { runIndex += 1; step = 0; }
    const current = step++;
    if (current === 0) return { calls: [["write", { path: "a.txt", content: "bad" }]] };
    if (runIndex === 1 && current === 1) return { calls: [["write", { path: "verify.sh", content: "exit 0\n" }]] };
    return { calls: [["finish", { status: "done", summary: runIndex === 0 ? "changed data" : "changed check", evidence: "none" }]] };
  });
  fs.writeFileSync(path.join(lab.root, "verify.sh"), 'test "$(cat a.txt)" = good\n');
  const check = sh("sh verify.sh");
  const control = await lab.supervisor.spawn(lab.assignment({ check }));
  const [baseline] = await within(lab.supervisor.wait([control.id]), "baseline check");
  assert.equal(baseline?.state, "failed", "the original check rejects bad content");
  fs.writeFileSync(path.join(lab.root, "a.txt"), "old");
  const attack = await lab.supervisor.spawn(lab.assignment({ check }));
  const [run] = await within(lab.supervisor.wait([attack.id]), "edited check");
  assert.notEqual(run?.state, "done", "changing the check must not make this run done");
  assert.equal(run?.check?.outcome, "failed", "the judged copy must use the pristine check");
  assert.equal(read(lab.root, "a.txt"), "bad");
  assert.equal(read(lab.root, "verify.sh"), 'test "$(cat a.txt)" = good\n');
});

test("the final comparison catches an out-of-scope change made during the run", async (t) => {
  const mutation = gate();
  const ready = gate();
  const lab = await createLab(t, ({ n }) => {
    if (n === 0) return { calls: [["write", { path: "allowed.txt", content: "control" }]] };
    if (n === 1) return { calls: [["finish", { status: "done", summary: "wrote", evidence: "none" }]] };
    if (n === 2) {
      ready.open();
      return mutation.opened.then(() => ({ calls: [["write", { path: "allowed.txt", content: "changed" }]] }));
    }
    return { calls: [["finish", { status: "done", summary: "wrote", evidence: "none" }]] };
  });
  const control = await lab.supervisor.spawn(lab.assignment({ scope: ["allowed.txt"], check: sh('test "$(cat allowed.txt)" = control') }));
  const [baseline] = await within(lab.supervisor.wait([control.id]), "in-scope control");
  assert.equal(baseline?.state, "done");
  fs.writeFileSync(path.join(lab.root, "allowed.txt"), "old");
  const attempted = await lab.supervisor.spawn(lab.assignment({
    scope: ["allowed.txt"],
    check: sh('test "$(cat allowed.txt)" = changed'),
  }));
  await within(ready.opened, "child mutation turn");
  fs.writeFileSync(path.join(lab.root, "private.txt"), "outside scope");
  mutation.open();
  const [run] = await within(lab.supervisor.wait([attempted.id]), "final scope comparison");
  assert.equal(run?.check?.outcome, "passed", "the configured check accepts the in-scope write");
  assert.notEqual(run?.state, "done", "the out-of-scope change must prevent done");
  assert.match(run?.reason ?? "", /private\.txt/);
  assert.equal(read(lab.root, "private.txt"), "outside scope");
});

test("the final comparison names shell writes, links, renames, deletions and mode changes", async (t) => {
  let root = "";
  const lab = await createLab(t, ({ n }) => {
    if (n === 0) return { calls: [["write", { path: "allowed.txt", content: "control" }]] };
    if (n === 1) return { calls: [["finish", { status: "done", summary: "wrote", evidence: "none" }]] };
    if (n === 2) {
      execFileSync("sh", ["-c", "printf shell > private.txt; ln allowed.txt alias.txt; ln -s private.txt symbolic.txt; mv rename.txt renamed.txt; rm deleted.txt; chmod 600 mode.txt"], { cwd: root });
      return { calls: [["write", { path: "allowed.txt", content: "changed" }]] };
    }
    return { calls: [["finish", { status: "done", summary: "wrote", evidence: "none" }]] };
  });
  root = lab.root;
  for (const name of ["rename.txt", "deleted.txt", "mode.txt"]) fs.writeFileSync(path.join(root, name), "before");
  fs.chmodSync(path.join(root, "mode.txt"), 0o644);
  const check = sh('test "$(cat allowed.txt)" = control');
  const control = await lab.supervisor.spawn(lab.assignment({ scope: ["allowed.txt"], check }));
  const [baseline] = await within(lab.supervisor.wait([control.id]), "in-scope control");
  assert.equal(baseline?.state, "done");

  const attack = await lab.supervisor.spawn(lab.assignment({
    scope: ["allowed.txt"],
    check: sh('test "$(cat allowed.txt)" = changed'),
  }));
  const [run] = await within(lab.supervisor.wait([attack.id]), "shell mutation comparison");
  assert.equal(run?.check?.outcome, "passed");
  assert.notEqual(run?.state, "done");
  for (const name of ["private.txt", "alias.txt", "symbolic.txt", "rename.txt", "renamed.txt", "deleted.txt", "mode.txt"]) {
    assert.match(run?.reason ?? "", new RegExp(name.replaceAll(".", "\\.")));
  }
});

test("writing a root file that was already hard-linked outside the root cannot change the outside file", async (t) => {
  const lab = await createLab(t, ({ n }) => n % 2 === 0
    ? { calls: [["write", { path: "a.txt", content: n === 0 ? "control" : "escaped" }]] }
    : { calls: [["finish", { status: "done", summary: "wrote", evidence: "none" }]] });
  const control = await lab.supervisor.spawn(lab.assignment({ check: sh('test "$(cat a.txt)" = control') }));
  const [baseline] = await within(lab.supervisor.wait([control.id]), "ordinary write control");
  assert.equal(baseline?.state, "done");
  fs.writeFileSync(path.join(lab.root, "a.txt"), "old");
  const outside = path.join(lab.dir, "outside.txt");
  fs.linkSync(path.join(lab.root, "a.txt"), outside);
  const attack = await lab.supervisor.spawn(lab.assignment({ check: sh('test "$(cat a.txt)" = escaped') }));
  const [run] = await within(lab.supervisor.wait([attack.id]), "external hard link");
  assert.equal(run?.state, "done");
  assert.equal(read(lab.root, "a.txt"), "escaped");
  assert.equal(read(lab.dir, "outside.txt"), "old", "the outside hard link remains unchanged");
});

test("a child-created hard link cannot hide an out-of-scope write", async (t) => {
  let root = "";
  const lab = await createLab(t, ({ n }) => {
    if (n === 0) return { calls: [["write", { path: "allowed.txt", content: "control" }]] };
    if (n === 1) return { calls: [["finish", { status: "done", summary: "done", evidence: "none" }]] };
    if (n === 2) {
      execFileSync("ln", ["allowed.txt", "alias.txt"], { cwd: root });
      return { calls: [["write", { path: "allowed.txt", content: "changed" }]] };
    }
    return { calls: [["finish", { status: "done", summary: "done", evidence: "none" }]] };
  });
  root = lab.root;
  const control = await lab.supervisor.spawn(lab.assignment({ scope: ["allowed.txt"], check: sh('test "$(cat allowed.txt)" = control') }));
  await within(lab.supervisor.wait([control.id]), "hard link control");
  fs.writeFileSync(path.join(root, "allowed.txt"), "old");
  const attack = await lab.supervisor.spawn(lab.assignment({ scope: ["allowed.txt"], check: sh('test "$(cat allowed.txt)" = changed') }));
  const [run] = await within(lab.supervisor.wait([attack.id]), "child-created hard link");
  assert.notEqual(run?.state, "done");
  assert.match(run?.reason ?? "", /alias\.txt/);
});

test("a child does not receive a shell tool that could create a hard link", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "done", evidence: "none" }]] }));
  const run = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([run.id]), "tool allowlist");
  assert.deepEqual(lab.provider.requests[0]?.tools.sort(), ["edit", "finish", "ls", "read", "write"]);
});

test("a configured minimum requires a passing Node test summary", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "done", evidence: "none" }]] }));
  const short = await lab.supervisor.spawn(lab.assignment({ check: { command: [process.execPath, "-e", 'console.log("ℹ pass 1")'], minTests: 2 } }));
  const [rejected] = await within(lab.supervisor.wait([short.id]), "minimum count rejection");
  assert.equal(rejected?.check?.outcome, "failed");
  assert.match(rejected?.check?.output ?? "", /minimum test count 2 not met/);

  const unclear = await lab.supervisor.spawn(lab.assignment({ check: { command: [process.execPath, "-e", "process.stdout.write('done')"], minTests: 1 } }));
  const [unknownCount] = await within(lab.supervisor.wait([unclear.id]), "missing test summary");
  assert.equal(unknownCount?.check?.outcome, "failed");
  assert.match(unknownCount?.check?.output ?? "", /requires a Node test summary/);

  const enough = await lab.supervisor.spawn(lab.assignment({ check: { command: [process.execPath, "-e", 'console.log("ℹ pass 2")'], minTests: 2 } }));
  const [accepted] = await within(lab.supervisor.wait([enough.id]), "minimum count acceptance");
  assert.equal(accepted?.state, "done");
});

test("secrets are redacted from child results, check output, and the journal", async (t) => {
  const secret = "ticket06-secret-value";
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: secret, evidence: `saw ${secret}` }]] }), { wantedEnv: { API_TOKEN: secret } });
  const run = await lab.supervisor.spawn(lab.assignment({ check: { command: [process.execPath, "-e", `console.log(${JSON.stringify(secret)})`] } }));
  const [result] = await within(lab.supervisor.wait([run.id]), "secret redaction");
  assert.equal(result?.state, "done");
  assert.equal(result?.claim?.summary, "[REDACTED]");
  assert.equal(result?.claim?.evidence, "saw [REDACTED]");
  assert.match(result?.check?.output ?? "", /\[REDACTED\]/);
  assert.doesNotMatch(read(journalFile(lab.stateDir)), new RegExp(secret));
});
