import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";

test("startup removes a private assignment only after its recorded owner is proved dead", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-private-recovery-"));
  const stateDir = path.join(directory, "state");
  const journalDir = path.join(stateDir, "journal");
  const assignments = path.join(stateDir, "assignments");
  fs.mkdirSync(journalDir, { recursive: true });
  fs.mkdirSync(assignments);
  const deadOwner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const deadOwnerPid = deadOwner.pid;
  if (deadOwnerPid === undefined) throw new Error("owner fixture did not start");
  const deadStat = fs.readFileSync(`/proc/${deadOwnerPid}/stat`, "utf8");
  const deadTicks = deadStat.slice(deadStat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  process.kill(deadOwnerPid, "SIGKILL");
  await once(deadOwner, "exit");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const deadRun = "11111111-1111-4111-8111-111111111111";
  const liveRun = "22222222-2222-4222-8222-222222222222";
  fs.writeFileSync(path.join(assignments, `${deadRun}.json`), "private");
  fs.writeFileSync(path.join(assignments, `${liveRun}.json`), "private");
  const ownStat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const ownTicks = ownStat.slice(ownStat.lastIndexOf(")") + 2).split(" ")[19];
  writeSegment(journalDir, "000001.jsonl", [
    { type: "supervisor_opened", format: 1, process: { pid: deadOwnerPid, startTicks: deadTicks, bootId } },
    accepted(deadRun), ended(deadRun),
  ]);
  writeSegment(journalDir, "000002.jsonl", [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks: ownTicks, bootId } },
    accepted(liveRun), ended(liveRun),
  ]);

  const supervisor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => supervisor.close());
  assert.equal(fs.existsSync(path.join(assignments, `${deadRun}.json`)), false, "the dead owner's private file remains");
  assert.equal(fs.existsSync(path.join(assignments, `${liveRun}.json`)), true, "the live owner's private file was removed");

  const linkedState = path.join(directory, "linked-state");
  const linkedJournal = path.join(linkedState, "journal");
  const outside = path.join(directory, "outside-assignments");
  fs.mkdirSync(linkedJournal, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, `${deadRun}.json`), "private");
  fs.symlinkSync(outside, path.join(linkedState, "assignments"));
  writeSegment(linkedJournal, "000001.jsonl", [
    { type: "supervisor_opened", format: 1, process: { pid: deadOwnerPid, startTicks: deadTicks, bootId } },
    accepted(deadRun), ended(deadRun),
  ]);
  const linkedSuccessor = await createSupervisor({ stateDir: linkedState, agents: {} });
  t.after(() => linkedSuccessor.close());
  assert.equal(fs.readFileSync(path.join(outside, `${deadRun}.json`), "utf8"), "private", "cleanup followed a planted assignment-directory link");
});

test("a failed crash cleanup is recorded on the interrupted result and retried on the next start", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-private-retry-"));
  const stateDir = path.join(directory, "state");
  const journalDir = path.join(stateDir, "journal");
  const assignments = path.join(stateDir, "assignments");
  fs.mkdirSync(journalDir, { recursive: true });
  fs.mkdirSync(assignments);
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const ownerPid = owner.pid;
  if (ownerPid === undefined) throw new Error("owner fixture did not start");
  const ownerStat = fs.readFileSync(`/proc/${ownerPid}/stat`, "utf8");
  const ownerTicks = ownerStat.slice(ownerStat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const run = "44444444-4444-4444-8444-444444444444";
  fs.writeFileSync(path.join(assignments, `${run}.json`), "private");
  writeSegment(journalDir, "000001.jsonl", [
    { type: "supervisor_opened", format: 1, process: { pid: ownerPid, startTicks: ownerTicks, bootId } },
    accepted(run),
  ]);
  process.kill(ownerPid, "SIGKILL");
  await once(owner, "exit");
  fs.chmodSync(assignments, 0o500);
  t.after(() => {
    fs.chmodSync(assignments, 0o700);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const first = await createSupervisor({ stateDir, agents: {} });
  const snapshot = first.list().find((entry) => entry.id === run);
  assert.equal(snapshot?.state, "interrupted");
  assert.deepEqual(snapshot?.privateFileRemovalFailure, { code: "EACCES" });
  await first.close();
  const recorded = fs.readFileSync(path.join(journalDir, fs.readdirSync(journalDir).sort().at(-1) ?? ""), "utf8");
  assert.match(recorded, /"privateFileRemovalFailure":\{"code":"EACCES"\}/);

  fs.chmodSync(assignments, 0o700);
  const successor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => successor.close());
  assert.equal(fs.existsSync(path.join(assignments, `${run}.json`)), false);
});

function accepted(run: string): Record<string, unknown> {
  return { type: "run_accepted", run, assignment: { agent: "writer", task: "task", root: "/tmp" }, agent: { model: "fake/fake", tools: [] } };
}

function ended(run: string): Record<string, unknown> {
  return { type: "run_ended", run, ending: { state: "failed" }, privateFileRemovalFailure: { code: "EACCES" } };
}

function writeSegment(directory: string, file: string, facts: Record<string, unknown>[]): void {
  let previous = "0".repeat(64);
  const lines = facts.map((fact, index) => {
    const body = JSON.stringify({ seq: index + 1, prev: previous, t: Date.now(), ...fact });
    const sum = createHash("sha256").update(body).digest("hex");
    previous = sum;
    return `${body.slice(0, -1)},"sum":"${sum}"}`;
  });
  fs.writeFileSync(path.join(directory, file), `${lines.join("\n")}\n`);
}
