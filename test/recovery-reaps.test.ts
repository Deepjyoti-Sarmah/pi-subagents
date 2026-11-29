import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";

test("startup ends a leftover child only when its recorded process identity still matches", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-reap-"));
  const stateDir = path.join(directory, "state");
  fs.mkdirSync(stateDir);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const childPid = child.pid;
  if (childPid === undefined) throw new Error("child process did not start");
  const mismatched = spawn(process.execPath, ["-e", 'process.on("message", () => process.send("pong")); setInterval(() => {}, 1000)'], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const mismatchedPid = mismatched.pid;
  if (mismatchedPid === undefined) throw new Error("identity control process did not start");
  const bootMismatched = spawn(process.execPath, ["-e", 'process.on("message", () => process.send("pong")); setInterval(() => {}, 1000)'], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const bootMismatchedPid = bootMismatched.pid;
  if (bootMismatchedPid === undefined) throw new Error("boot identity control process did not start");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) process.kill(childPid, "SIGKILL");
    if (mismatched.connected) mismatched.kill("SIGKILL");
    if (bootMismatched.connected) bootMismatched.kill("SIGKILL");
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const stat = fs.readFileSync(`/proc/${childPid}/stat`, "utf8");
  const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const mismatchedStat = fs.readFileSync(`/proc/${mismatchedPid}/stat`, "utf8");
  const mismatchedTicks = mismatchedStat.slice(mismatchedStat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const pid = process.pid;
  const ownStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const ownTicks = ownStat.slice(ownStat.lastIndexOf(")") + 2).split(" ")[19];
  const run = "11111111-1111-4111-8111-111111111111";
  const journalDir = path.join(stateDir, "journal");
  fs.mkdirSync(journalDir);
  const facts: Record<string, unknown>[] = [
    { type: "supervisor_opened", format: 1, process: { pid, startTicks: ownTicks, bootId } },
    { type: "run_accepted", run, assignment: { agent: "writer", task: "task", root: directory }, agent: { model: "fake/fake", tools: [] } },
    { type: "child_started", run, process: { pid: childPid, startTicks: ticks, bootId } },
    { type: "run_accepted", run: "22222222-2222-4222-8222-222222222222", assignment: { agent: "writer", task: "control", root: directory }, agent: { model: "fake/fake", tools: [] } },
    { type: "child_started", run: "22222222-2222-4222-8222-222222222222", process: { pid: mismatchedPid, startTicks: mismatchedTicks === undefined ? "mismatch" : `${mismatchedTicks}x`, bootId } },
    { type: "run_accepted", run: "33333333-3333-4333-8333-333333333333", assignment: { agent: "writer", task: "boot control", root: directory }, agent: { model: "fake/fake", tools: [] } },
    { type: "child_started", run: "33333333-3333-4333-8333-333333333333", process: { pid: bootMismatchedPid, startTicks: ticksOf(bootMismatchedPid), bootId: `${bootId}-changed` } },
  ];
  let previous = "0".repeat(64);
  const lines = facts.map((fact, index) => {
    const body = JSON.stringify({ seq: index + 1, prev: previous, t: Date.now(), ...fact });
    const sum = createHash("sha256").update(body).digest("hex");
    previous = sum;
    return `${body.slice(0, -1)},"sum":"${sum}"}`;
  });
  fs.writeFileSync(path.join(journalDir, "000001.jsonl"), `${lines.join("\n")}\n`);
  const supervisor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => supervisor.close());
  assert.equal(supervisor.list().find((snapshot) => snapshot.id === run)?.state, "interrupted");
  await new Promise<void>((resolve) => {
    const deadline = Date.now() + 3000;
    const check = () => {
      try { process.kill(childPid, 0); }
      catch { resolve(); return; }
      if (Date.now() >= deadline) { resolve(); return; }
      setTimeout(check, 10);
    };
    check();
  });
  assert.equal(fs.existsSync(`/proc/${childPid}`), false, "the exact recorded leftover process is still alive");
  assert.equal(await ping(mismatched), "pong", "a PID with a mismatched start time was killed");
  assert.equal(await ping(bootMismatched), "pong", "a PID with a mismatched boot id was killed");
  mismatched.kill("SIGKILL");
  bootMismatched.kill("SIGKILL");
});

function ticksOf(pid: number): string | null {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
}

function ping(child: ReturnType<typeof spawn>): Promise<string> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve("no response"), 1000);
    child.once("message", (message: unknown) => {
      clearTimeout(timer);
      resolve(typeof message === "string" ? message : "invalid response");
    });
    child.send("ping", (error) => {
      if (!error) return;
      clearTimeout(timer);
      resolve("send failed");
    });
  });
}
