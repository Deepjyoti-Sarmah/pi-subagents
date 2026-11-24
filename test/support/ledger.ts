import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

export const LEDGER = path.resolve(import.meta.dirname, "../../tools/ledger.ts");

export function createRepository(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(directory, "code.txt"), "one");
  git("add", "-A");
  git("commit", "-qm", "base");
  return directory;
}

export function commit(cwd: string): void {
  const result = spawnSync("sh", ["-c", "git add -A && git -c user.name=t -c user.email=t@example.invalid commit -qm next"], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

export function change(cwd: string, name: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
  fs.writeFileSync(path.join(cwd, name), text);
}

export function runLedger(cwd: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [LEDGER, ...args], { cwd, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

export function record(cwd: string, kind: string, shell: string, ...options: string[]) {
  return runLedger(cwd, "run", "--actor", "a1", "--ticket", "01", "--kind", kind, "--label", "c1", ...options, "--", "sh", "-c", shell);
}

export const CHECK = "grep -q fixed code.txt || { echo not fixed; exit 1; }";

export function recordRedThenGreen(cwd: string, ...options: string[]): void {
  const red = record(cwd, "red", CHECK, "--expect", "not fixed", ...options);
  assert.equal(red.status, 0, red.output);
  change(cwd, "code.txt", "fixed");
  commit(cwd);
  const green = record(cwd, "green", CHECK, ...options);
  assert.equal(green.status, 0, green.output);
}

export const gate = (cwd: string) => runLedger(cwd, "gate", "--ticket", "01");
export const review = (cwd: string, actor: string, verdict: string, shell = "true") => record(cwd, "review", shell, "--actor", actor, "--verdict", verdict, "--label", "review");

/** Approved first, so a refusal has a cause other than a missing approval. */
export function approveThenGate(cwd: string, ticket = "01") {
  const approval = record(cwd, "review", "true", "--actor", "reviewer", "--verdict", "approve", "--label", "review", "--ticket", ticket);
  assert.equal(approval.status, 0, approval.output);
  return runLedger(cwd, "gate", "--ticket", ticket);
}

export function assertPasses(result: { status: number | null; output: string }): void {
  assert.equal(result.status, 0, result.output);
}

/** A crash is not a refusal. */
export function assertRefused(result: { status: number | null; output: string }): void {
  assert.match(result.output, /^refused: /m);
  assert.equal(result.status, 1);
}

export const ledgerFile = (cwd: string) => path.join(cwd, ".git", "evidence", "ledger.jsonl");

export function recordRedThenGreenAfterRed(cwd: string): void {
  change(cwd, "code.txt", "fixed");
  commit(cwd);
  assertPasses(record(cwd, "green", CHECK));
}
