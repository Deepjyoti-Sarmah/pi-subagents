import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createSupervisor } from "../src/supervisor.ts";
import { createLab, sh, within } from "./support/lab.ts";
import { writeThenFinish } from "./support/lab.ts";

const LogRecord = Type.Record(Type.String(), Type.Unknown());
const Counters = Type.Record(Type.String(), Type.Number());

test("the event log alone explains a terminal run and carries bounded counters", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command: ["sh", "-c", "exit 0"] } }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish");
  assert.equal(snapshot?.state, "done");

  const logDir = path.join(lab.stateDir, "logs");
  const files = fs.readdirSync(logDir).sort();
  const records = files.flatMap((name) => fs.readFileSync(path.join(logDir, name), "utf8").trim().split("\n").map(parseLogRecord));
  const runRecords = records.filter((record) => record.run === id);
  const terminal = runRecords.findLast((record) => record.kind === "transition" && record.to === "done");
  assert.ok(terminal, "log must state the terminal outcome");
  assert.equal(terminal.reason, "supervisor check passed");
  assert.ok(runRecords.every((record) => typeof record.seq === "number" && typeof record.wallTime === "number" && typeof record.monotonicTime === "number"));
  assert.deepEqual(runRecords.map((record) => record.seq), runRecords.map((_record, index) => index + 1), "run log sequence is not contiguous");
  assert.ok(runRecords.every((record, index) => index === 0 || Number(record.monotonicTime) > Number(runRecords[index - 1]?.monotonicTime)));
  assert.equal(logCounter(terminal, "requests"), 2);
  assert.ok(logCounter(terminal, "checkTimeMs") >= 0);
  assert.equal(fs.statSync(path.join(logDir, files.at(-1) ?? "")).mode & 0o777, 0o600);
  const status = lab.supervisor.doctor();
  assert.equal(status.runs[0]?.id, id);
  assert.equal(status.orphans.length, 0);
  assert.deepEqual(status.worktrees, []);
  assert.equal(typeof status.containment.available, "boolean");
});

test("canary secrets from the environment, assigned files, child output and check errors are absent from event logs", async (t) => {
  const canary = "observability-canary-91f0";
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "done", summary: canary, evidence: canary }]] }, {
    wantedEnv: { API_TOKEN: canary },
    containment: { allowUncontained: true },
  });
  fs.writeFileSync(path.join(lab.root, "a.txt"), canary);
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(`echo ${canary} >&2; exit 1`) }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "secret-bearing check to finish");
  assert.equal(snapshot?.state, "failed");
  const logs = fs.readdirSync(path.join(lab.stateDir, "logs"))
    .map((name) => fs.readFileSync(path.join(lab.stateDir, "logs", name), "utf8")).join("\n");
  assert.doesNotMatch(logs, new RegExp(canary));
  assert.match(logs, /"to":"failed"/);
});

test("a failed log append does not stop a run or replace the journal", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const log = path.join(lab.stateDir, "logs", "events.jsonl");
  fs.rmSync(log, { force: true });
  fs.mkdirSync(log);
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command: ["sh", "-c", "exit 0"] } }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run with an unavailable log");
  assert.equal(snapshot?.state, "done");
  assert.ok(fs.readdirSync(path.join(lab.stateDir, "journal")).length > 0);
  assert.equal(lab.supervisor.doctor().logging.gap, true);
});

test("provider error text that matches a secret is absent from event logs", async (t) => {
  const canary = "injected provider error";
  const lab = await createLab(t, () => ({ status: 401 }), {
    wantedEnv: { API_TOKEN: canary },
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [snapshot] = await within(lab.supervisor.wait([id]), "provider error to finish");
  assert.equal(snapshot?.state, "failed");
  const logs = fs.readdirSync(path.join(lab.stateDir, "logs"))
    .map((name) => fs.readFileSync(path.join(lab.stateDir, "logs", name), "utf8")).join("\n");
  assert.doesNotMatch(logs, new RegExp(canary));
});

test("event logs rotate before exceeding the configured segment limit and retain the terminal record", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const logDir = path.join(lab.stateDir, "logs");
  const current = path.join(logDir, "events.jsonl");
  fs.writeFileSync(current, "x".repeat(1_048_500), { mode: 0o600 });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command: ["sh", "-c", "exit 0"] } }));
  await within(lab.supervisor.wait([id]), "rotating run");
  const files = fs.readdirSync(logDir).sort();
  assert.ok(files.includes("events.jsonl.1"));
  assert.ok(files.length <= 4);
  assert.ok(fs.statSync(current).size < 1_048_576);
  assert.equal(fs.statSync(current).mode & 0o777, 0o600);
  const records = fs.readFileSync(current, "utf8").trim().split("\n").map(parseLogRecord);
  const terminal = records.find((record) => record.run === id && record.to === "done");
  assert.ok(terminal);
  assert.ok(records.some((record) => record.historyGap === true));
});

test("retries and reminders are separate counters", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { rawCall: ["finish", "{"] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] }, {
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  await within(lab.supervisor.wait([id]), "retried malformed response");
  const records = fs.readFileSync(path.join(lab.stateDir, "logs", "events.jsonl"), "utf8").trim().split("\n").map(parseLogRecord);
  const terminal = records.findLast((record) => record.run === id && record.to === "done");
  assert.ok(terminal);
  assert.equal(logCounter(terminal, "retries"), 1);
  assert.equal(logCounter(terminal, "reminders"), 0);
});

test("request, token and cost counters preserve pi-reported usage", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["write", { path: "a.txt", content: "good" }]], tokens: 17 }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]], tokens: 17 }, {
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  await within(lab.supervisor.wait([id]), "usage-counted run");
  const records = fs.readFileSync(path.join(lab.stateDir, "logs", "events.jsonl"), "utf8").trim().split("\n").map(parseLogRecord);
  const terminal = records.findLast((record) => record.run === id && record.to === "done");
  assert.ok(terminal);
  assert.equal(logCounter(terminal, "requests"), 2);
  assert.equal(logCounter(terminal, "inputTokens"), 34);
  assert.equal(logCounter(terminal, "outputTokens"), 2);
  assert.equal(logCounter(terminal, "totalTokens"), 36);
  assert.equal(typeof logCounter(terminal, "cost"), "number");
});

test("recovery writes an interrupted terminal explanation that can be read from logs alone", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-observability-recovery-"));
  const stateDir = path.join(directory, "state");
  const root = path.join(directory, "root");
  const journal = path.join(stateDir, "journal");
  fs.mkdirSync(journal, { recursive: true });
  fs.mkdirSync(root);
  const run = "11111111-1111-4111-8111-111111111111";
  const facts: Record<string, unknown>[] = [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks: null, bootId: null } },
    {
      type: "run_accepted", run,
      assignment: { agent: "writer", task: "interrupted", root, check: { command: ["sh", "-c", "exit 0"] } },
      agent: { model: "fake/fake", tools: ["read"] },
    },
  ];
  let previous = "0".repeat(64);
  const lines = facts.map((fact, index) => {
    const body = JSON.stringify({ seq: index + 1, prev: previous, t: Date.now(), ...fact });
    const sum = createHash("sha256").update(body).digest("hex");
    previous = sum;
    return `${body.slice(0, -1)},"sum":"${sum}"}`;
  });
  fs.writeFileSync(path.join(journal, "000001.jsonl"), `${lines.join("\n")}\n`);
  let supervisor: Awaited<ReturnType<typeof createSupervisor>> | undefined;
  t.after(async () => {
    await supervisor?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  supervisor = await createSupervisor({ stateDir, agents: {} });
  const files = fs.readdirSync(path.join(stateDir, "logs"));
  const records = files.flatMap((name) => fs.readFileSync(path.join(stateDir, "logs", name), "utf8").trim().split("\n")
    .filter(Boolean).map(parseLogRecord));
  const terminal = records.findLast((record) => record.run === run && record.to === "interrupted");
  assert.ok(terminal, "missing interrupted terminal log");
  assert.equal(terminal.reason, "supervisor stopped before recording an ending");
  assert.deepEqual(supervisor.doctor().orphans, [{ id: run, reason: "supervisor stopped before recording an ending" }]);
});

test("an unverified terminal state is explained by its event log record", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] }), {
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "unverified run");
  const record = terminalLog(lab.stateDir, id, "unverified");
  assert.equal(record.reason, "no check was given");
});

test("a blocked terminal state is explained by its event log record", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }), {
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "blocked run");
  const record = terminalLog(lab.stateDir, id, "blocked");
  assert.equal(record.reason, "no access");
  assert.equal(logCounter(record, "challenges"), 2);
});

test("a cancelled terminal state is explained by its event log record", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "provider request before cancellation");
  await within(lab.supervisor.cancel([id]), "cancel run");
  assert.equal(terminalLog(lab.stateDir, id, "cancelled").reason, "cancelled by the caller");
});

test("a timed-out terminal state is explained by its event log record", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), {
    containment: { allowUncontained: true },
    deadlines: { wallMs: 1_000, firstResponseMs: 10_000 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "timed-out run");
  assert.equal(terminalLog(lab.stateDir, id, "timed_out").reason, "the run exceeded its wall limit of 1000 ms");
});

test("a child-crash terminal state is explained by its event log record", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "provider request before crash injection");
  const child = lab.processes().find(({ command }) => command.includes("/pi-coding-agent/dist/bundle/cli.js"));
  assert.ok(child, "positive control: the real pi child started");
  process.kill(child.pid, "SIGKILL");
  await within(lab.supervisor.wait([id]), "crashed run");
  assert.match(String(terminalLog(lab.stateDir, id, "crashed").reason), /pi exited/);
});

function terminalLog(stateDir: string, id: string, state: string): Record<string, unknown> {
  const records = fs.readdirSync(path.join(stateDir, "logs")).flatMap((name) =>
    fs.readFileSync(path.join(stateDir, "logs", name), "utf8").split("\n").filter(Boolean)
      .map(parseLogRecord));
  const record = records.findLast((item) => item.run === id && item.to === state);
  if (!record) throw new Error(`missing ${state} terminal log for ${id}`);
  return record;
}

test("denied child tools increment the denial counter without logging the denied path", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["write", { path: "outside.txt", content: "no" }]] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] }, {
    containment: { allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ scope: ["a.txt"], check: sh("exit 0") }));
  await within(lab.supervisor.wait([id]), "denied-tool run");
  const record = terminalLog(lab.stateDir, id, "done");
  assert.ok(logCounter(record, "denials") >= 1, "missing denied-tool counter");
  assert.doesNotMatch(fs.readFileSync(path.join(lab.stateDir, "logs", "events.jsonl"), "utf8"), /outside\.txt/);
});

function parseLogRecord(line: string): Record<string, unknown> {
  const value: unknown = JSON.parse(line);
  return Value.Parse(LogRecord, value);
}

function logCounter(record: Record<string, unknown>, name: string): number {
  if (!("counters" in record)) throw new Error("log record has no counters");
  const counters = Value.Parse(Counters, record.counters);
  return counters[name] ?? 0;
}

test("doctor reports whether process containment is available and why not", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doctor-containment-"));
  const supervisors: Awaited<ReturnType<typeof createSupervisor>>[] = [];
  t.after(async () => {
    for (const supervisor of supervisors) await supervisor.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const missing = await createSupervisor({ stateDir: path.join(directory, "missing"), agents: {}, containment: { bwrapPath: path.join(directory, "no-bwrap") } });
  supervisors.push(missing);
  assert.deepEqual(missing.doctor().containment, { available: false, reason: "bwrap PID namespace containment is unavailable" });
  const present = await createSupervisor({ stateDir: path.join(directory, "present"), agents: {} });
  supervisors.push(present);
  assert.deepEqual(present.doctor().containment, { available: true });
});
