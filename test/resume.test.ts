import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor, type Supervisor } from "../src/supervisor.ts";
import { createLab, PI_COMMAND, sh, within, type Lab } from "./support/lab.ts";

test("resume refuses a changed tree before it starts a child", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-resume-"));
  const root = path.join(directory, "root");
  const stateDir = path.join(directory, "state");
  const journalDir = path.join(stateDir, "journal");
  fs.mkdirSync(root);
  fs.mkdirSync(journalDir, { recursive: true });
  fs.writeFileSync(path.join(root, "work.txt"), "changed");
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const run = "11111111-1111-4111-8111-111111111111";
  const facts: Record<string, unknown>[] = [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks, bootId } },
    {
      type: "run_accepted", run, tree: "saved-tree", assignment: { agent: "writer", task: "task", root },
      agent: { model: "fake/fake", tools: ["read", "write"] },
    },
    { type: "run_ended", run, ending: { state: "interrupted" } },
  ];
  writeJournal(journalDir, facts);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const supervisor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => supervisor.close());
  const interrupted = supervisor.list()[0];
  assert.ok(interrupted);
  await assert.rejects(supervisor.resume(interrupted.id), /tree changed since the last saved tree/);
  assert.equal(fs.existsSync(path.join(stateDir, "assignments")), false, "resume wrote a private file");
});

test("resume creates a linked run with the original saved agent and does no work on open", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }));
  const originalAssignment = lab.assignment({ check: sh("true") });
  const original = await lab.supervisor.spawn(originalAssignment);
  await within(lab.supervisor.wait([original.id]), "initial run");
  const journalFile = path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal"))[0] ?? "");
  const savedTree = findAcceptedTree(journalFile, original.id);
  await lab.supervisor.close();

  const openedStat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const openedTicks = openedStat.slice(openedStat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const savedFacts: Record<string, unknown>[] = [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks: openedTicks, bootId } },
    {
      type: "run_accepted", run: original.id, tree: savedTree, assignment: originalAssignment,
      agent: { model: "fake/fake", tools: ["read", "write", "edit", "ls"] },
    },
    { type: "run_ended", run: original.id, ending: { state: "interrupted", reason: "simulated supervisor crash" } },
  ];
  writeJournal(path.dirname(journalFile), savedFacts);
  const successor = await createSupervisor({
    stateDir: lab.stateDir, agents: {}, pi: PI_COMMAND,
    env: {
      HOME: path.join(lab.dir, "home"), TMPDIR: path.join(lab.dir, "tmp"),
      PI_CODING_AGENT_DIR: path.join(lab.dir, "agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    },
  });
  t.after(() => successor.close());
  assert.deepEqual(successor.list().map(({ id, state }) => [id, state]), [[original.id, "interrupted"]]);
  assert.equal(lab.provider.requests.length, 1, "startup resumed work without a request");

  const resumed = await successor.resume(original.id);
  assert.notEqual(resumed.id, original.id);
  assert.equal(resumed.reused, false);
  const [snapshot] = await within(successor.wait([resumed.id]), "resumed run");
  assert.equal(snapshot?.state, "done");
  assert.equal(snapshot?.resumes, original.id);
  const accepted = findAcceptedRecord(path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal")).at(-1) ?? ""), resumed.id);
  assert.equal(accepted.resumes, original.id);
  assert.deepEqual(accepted.agent, { model: "fake/fake", tools: ["read", "write", "edit", "ls"] });
  assert.equal(lab.provider.requests.length, 2, "resume did not issue exactly one new request");
});

test("resume accepts the tree a check recorded after the child edited the root, and only once", async (t) => {
  const lab = await createLab(t, ({ n }) => ({ calls: [n === 0
    ? ["write", { path: "made.txt", content: "made by the child\n" }]
    : ["finish", { status: "done", summary: "s", evidence: "e" }]] }));
  const originalAssignment = lab.assignment({ check: sh("true") });
  const original = await lab.supervisor.spawn(originalAssignment);
  await within(lab.supervisor.wait([original.id]), "initial run");
  assert.equal(fs.readFileSync(path.join(lab.root, "made.txt"), "utf8"), "made by the child\n");
  const journalFile = path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal"))[0] ?? "");
  const accepted = findAcceptedRecord(journalFile, original.id);
  const checked = findRecord(journalFile, original.id, "checked");
  await lab.supervisor.close();

  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  writeJournal(path.dirname(journalFile), [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks, bootId } },
    { type: "run_accepted", run: original.id, tree: accepted.tree, assignment: originalAssignment, agent: accepted.agent },
    { type: "checked", run: original.id, check: checked.check },
    { type: "run_ended", run: original.id, ending: { state: "interrupted", reason: "simulated supervisor crash" } },
  ]);
  const successor = await createSupervisor({
    stateDir: lab.stateDir, agents: {}, pi: PI_COMMAND,
    env: {
      HOME: path.join(lab.dir, "home"), TMPDIR: path.join(lab.dir, "tmp"),
      PI_CODING_AGENT_DIR: path.join(lab.dir, "agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    },
  });
  t.after(() => successor.close());

  const both = await Promise.allSettled([successor.resume(original.id), successor.resume(original.id)]);
  const started = both.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value.id] : []);
  const refused = both.flatMap((outcome) => outcome.status === "rejected" ? [String(outcome.reason)] : []);
  assert.equal(started.length, 1, `resumed ${started.length} times: ${refused.join("; ")}`);
  assert.match(refused[0] ?? "", /already being resumed/);
  await within(successor.wait(started), "resumed run");
  await assert.rejects(successor.resume(original.id), /already resumed by run/);
});

test("after a crash, a changed tree is resumed only when the caller accepts it, and the journal says so", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }));
  const originalAssignment = lab.assignment({ check: sh("true") });
  const original = await lab.supervisor.spawn(originalAssignment);
  await within(lab.supervisor.wait([original.id]), "initial run");
  const journalFile = path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal"))[0] ?? "");
  const accepted = findAcceptedRecord(journalFile, original.id);
  await lab.supervisor.close();
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  writeJournal(path.dirname(journalFile), [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks, bootId } },
    { type: "run_accepted", run: original.id, tree: accepted.tree, assignment: originalAssignment, agent: accepted.agent },
    { type: "run_ended", run: original.id, ending: { state: "interrupted", reason: "simulated supervisor crash" } },
  ]);
  fs.writeFileSync(path.join(lab.root, "lost.txt"), "written before the crash, after the last check\n");

  const successor = await reopen(lab);
  t.after(() => successor.close());
  await assert.rejects(successor.resume(original.id), /tree changed since the last saved tree/);
  await assert.rejects(successor.resume(original.id, { acceptChangedTree: false }), /tree changed since the last saved tree/);
  const resumed = await successor.resume(original.id, { acceptChangedTree: true });
  await within(successor.wait([resumed.id]), "resumed run");
  const record = findAcceptedRecord(path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal")).at(-1) ?? ""), resumed.id);
  assert.equal(record.resumes, original.id);
  assert.notEqual(record.tree, accepted.tree);
  assert.deepEqual(record.changedTreeAccepted, { saved: [accepted.tree] });
  await assert.rejects(successor.resume(original.id, { acceptChangedTree: true }), /already resumed by run/);
});

test("after a restart, resume refuses a run that a journaled run already resumed", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-resume-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "root");
  const stateDir = path.join(directory, "state");
  fs.mkdirSync(root);
  fs.mkdirSync(path.join(stateDir, "journal"), { recursive: true });
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  const assignment = { agent: "writer", task: "task", root };
  const agent = { model: "fake/fake", tools: ["read", "write"] };
  writeJournal(path.join(stateDir, "journal"), [
    { type: "supervisor_opened", format: 1, process: { pid: process.pid, startTicks, bootId } },
    { type: "run_accepted", run: first, tree: "saved-tree", assignment, agent },
    { type: "run_ended", run: first, ending: { state: "interrupted" } },
    { type: "run_accepted", run: second, tree: "saved-tree", assignment, agent, resumes: first },
    { type: "run_ended", run: second, ending: { state: "interrupted" } },
  ]);
  const supervisor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => supervisor.close());
  const saved = supervisor.list().find(({ id }) => id === first);
  assert.ok(saved);
  await assert.rejects(supervisor.resume(saved.id), new RegExp(`already resumed by run ${second}`));
});

async function reopen(lab: Lab): Promise<Supervisor> {
  return createSupervisor({
    stateDir: lab.stateDir, agents: {}, pi: PI_COMMAND,
    env: {
      HOME: path.join(lab.dir, "home"), TMPDIR: path.join(lab.dir, "tmp"),
      PI_CODING_AGENT_DIR: path.join(lab.dir, "agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
    },
  });
}

function writeJournal(directory: string, facts: Record<string, unknown>[]): void {
  let previous = "0".repeat(64);
  const lines = facts.map((fact, index) => {
    const body = JSON.stringify({ seq: index + 1, prev: previous, t: Date.now(), ...fact });
    const sum = createHash("sha256").update(body).digest("hex");
    previous = sum;
    return `${body.slice(0, -1)},"sum":"${sum}"}`;
  });
  fs.writeFileSync(path.join(directory, "000001.jsonl"), `${lines.join("\n")}\n`);
}

function findAcceptedTree(file: string, run: string): string {
  const found = findAcceptedRecord(file, run).tree;
  if (typeof found !== "string") throw new Error("the initial run has no saved tree");
  return found;
}

function findAcceptedRecord(file: string, run: string): Record<string, unknown> {
  for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const record: unknown = JSON.parse(line);
    if (typeof record === "object" && record !== null && "type" in record && record.type === "run_accepted"
      && "run" in record && record.run === run) return record;
  }
  throw new Error(`no accepted run ${run} in ${file}`);
}

function findRecord(file: string, run: string, type: string): Record<string, unknown> {
  for (const line of fs.readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const record: unknown = JSON.parse(line);
    if (typeof record === "object" && record !== null && "type" in record && record.type === type
      && "run" in record && record.run === run) return record;
  }
  throw new Error(`no ${type} record of run ${run} in ${file}`);
}
