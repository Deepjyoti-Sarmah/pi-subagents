import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LEDGER, assertRefused, commit, createRepository, gate, ledgerFile, record, runLedger } from "../support/ledger.ts";

test("a red run is accepted when the command fails for the stated reason", (t) => {
  const repo = createRepository(t);
  assert.equal(record(repo, "red", "echo expected 2 got 1; exit 1", "--expect", "expected 2").status, 0);
  assert.equal(runLedger(repo, "verify").status, 0);
});

test("a red run is refused when the command passes or fails for another reason", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "red", "echo expected 2; exit 0", "--expect", "expected 2"));
  assertRefused(record(repo, "red", "echo SyntaxError; exit 1", "--expect", "expected 2"));
  assert.equal(fs.existsSync(ledgerFile(repo)), false);
  assert.equal(record(repo, "red", "echo expected 2; exit 1", "--expect", "expected 2").status, 0, "control: the same run is accepted when it qualifies");
});

test("a green run is refused when the command fails", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "green", "exit 3"));
  assert.equal(record(repo, "green", "exit 0").status, 0);
});

test("a mutant is refused when the tree equals the last green tree", (t) => {
  const repo = createRepository(t);
  record(repo, "green", "exit 0");
  assertRefused(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom"));
  fs.writeFileSync(path.join(repo, "code.txt"), "broken");
  assert.equal(record(repo, "mutant", "echo boom; exit 1", "--expect", "boom").status, 0);
});

test("editing, removing or reordering an entry is detected", (t) => {
  const repo = createRepository(t);
  for (const n of ["1", "2", "3"]) record(repo, "green", `echo ${n}`);
  const original = fs.readFileSync(ledgerFile(repo), "utf8");
  const [first = "", second = "", third = ""] = original.trimEnd().split("\n");
  const tampered = [
    original.replace("echo 2", "echo 9"),
    [first, third].join("\n") + "\n",
    [second, first, third].join("\n") + "\n",
    original.slice(0, -20),
  ];
  for (const text of tampered) {
    fs.writeFileSync(ledgerFile(repo), text);
    assertRefused(runLedger(repo, "verify"));
    assertRefused(record(repo, "green", "exit 0"));
  }
  fs.writeFileSync(ledgerFile(repo), original);
  assert.equal(runLedger(repo, "verify").status, 0);
});

test("removing the newest entries is detected against a saved head", (t) => {
  const repo = createRepository(t);
  record(repo, "green", "echo 1");
  record(repo, "green", "echo 2");
  const head = runLedger(repo, "head").output.trim();
  assert.equal(runLedger(repo, "verify", "--contains", head).status, 0);
  const lines = fs.readFileSync(ledgerFile(repo), "utf8").trimEnd().split("\n");
  fs.writeFileSync(ledgerFile(repo), (lines[0] ?? "") + "\n");
  assert.equal(runLedger(repo, "verify").status, 0, "control: a shortened chain is self-consistent");
  assertRefused(runLedger(repo, "verify", "--contains", head));
});

test("concurrent writers lose and corrupt nothing", async (t) => {
  const repo = createRepository(t);
  const exits = await Promise.all(Array.from({ length: 12 }, (_, n) => new Promise<number | null>((resolve) => {
    spawn(process.execPath, [LEDGER, "run", "--actor", `a${n}`, "--ticket", "01", "--kind", "green", "--label", `c${n}`, "--", "true"], { cwd: repo, stdio: "ignore" }).once("exit", resolve);
  })));
  assert.deepEqual(exits, Array.from({ length: 12 }, () => 0));
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8").trimEnd().split("\n").length, 12);
  assert.equal(runLedger(repo, "verify").status, 0);
});

test("the gate needs a red, then a green of the same command on changed code", (t) => {
  const repo = createRepository(t);
  const check = "grep -q fixed code.txt || { echo not fixed; exit 1; }";
  const gate = () => runLedger(repo, "gate", "--ticket", "01");
  assert.equal(record(repo, "red", check, "--expect", "not fixed").status, 0);
  assertRefused(gate());
  fs.writeFileSync(path.join(repo, "code.txt"), "fixed");
  commit(repo);
  assert.equal(record(repo, "green", "true").status, 0);
  assertRefused(gate());
  assert.equal(record(repo, "green", check).status, 0);
  assert.equal(gate().status, 0);
});

test("the gate refuses a green that never had a red", (t) => {
  const repo = createRepository(t);
  assert.equal(record(repo, "green", "true").status, 0);
  assertRefused(runLedger(repo, "gate", "--ticket", "01"));
});

test("stored command output that was altered is detected", (t) => {
  const repo = createRepository(t);
  record(repo, "green", "echo evidence");
  const outputs = path.join(repo, ".git", "evidence", "outputs");
  const [name = ""] = fs.readdirSync(outputs);
  fs.writeFileSync(path.join(outputs, name), "forged");
  assertRefused(runLedger(repo, "verify"));
});

test("an entry spliced in from another valid ledger is detected", (t) => {
  const [repo, other] = [createRepository(t), createRepository(t)];
  for (const shell of ["echo 1", "echo 2"]) assert.equal(record(repo, "green", shell).status, 0);
  for (const shell of ["echo 1", "echo 2"]) assert.equal(record(other, "green", shell).status, 0);
  assert.equal(runLedger(other, "verify").status, 0, "control: the donor is valid");
  const [first = ""] = fs.readFileSync(ledgerFile(repo), "utf8").split("\n");
  const [, second = ""] = fs.readFileSync(ledgerFile(other), "utf8").split("\n");
  fs.writeFileSync(ledgerFile(repo), `${first}\n${second}\n`);
  assertRefused(runLedger(repo, "verify"));
});

test("the gate refuses a test that turned green without any code change", (t) => {
  const repo = createRepository(t);
  const flaky = "test -f .git/ran || { touch .git/ran; echo unlucky; exit 1; }";
  assert.equal(record(repo, "red", flaky, "--expect", "unlucky").status, 0);
  assert.equal(record(repo, "green", flaky).status, 0);
  assertRefused(runLedger(repo, "gate", "--ticket", "01"));
});

test("a run that changes the code it describes is refused", (t) => {
  const repo = createRepository(t);
  assertRefused(record(repo, "green", "echo changed > code.txt"));
});
