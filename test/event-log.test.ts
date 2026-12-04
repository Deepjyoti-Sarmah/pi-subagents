// What a viewer pane needs from the event log (ticket 15, decisions 8 and 11), read back as a viewer would.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createLab, sh, within, writeThenFinish } from "./support/lab.ts";

const LogRecord = Type.Record(Type.String(), Type.Unknown());

function readLog(stateDir: string, run: string): Record<string, unknown>[] {
  const logDir = path.join(stateDir, "logs");
  return fs.readdirSync(logDir).sort().reverse()
    .flatMap((name) => fs.readFileSync(path.join(logDir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line))
    .map((value) => Value.Parse(LogRecord, value))
    .filter((record) => record.run === run);
}

test("the event log opens a run with its agent and the number of scope paths, never the task or the paths", async (t) => {
  const canary = "start-canary-5e1d";
  const lab = await createLab(t, writeThenFinish(), { wantedEnv: { API_TOKEN: canary }, containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({
    task: `change a.txt for ${canary}\nthe second line stays private`, scope: ["a.txt", "scope-marker-91c4.txt"],
    check: { command: ["sh", "-c", "exit 0"] },
  }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const start = readLog(lab.stateDir, id).find((record) => record.kind === "start");
  assert.ok(start, "the log must open the run");
  assert.equal(start.agent, "writer");
  assert.equal(start.scopeCount, 2);
  assert.equal("scope" in start, false);
  // Ticket 01: the task never stays on disk, so the log holds no part of it (owner, 2026-12-03).
  assert.equal("task" in start, false);
  assert.equal(readLog(lab.stateDir, id).some((record) => JSON.stringify(record).includes("change a.txt")), false);
  // Ticket 01 holds the scope private too: no record names a scope path that the child never touched.
  assert.equal(readLog(lab.stateDir, id).some((record) => JSON.stringify(record).includes("scope-marker-91c4")), false);
});

test("the event log has one record per tool call, naming the tool only", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["read", { path: "a.txt" }]] }
    : n === 1
      ? { calls: [["write", { path: "b.txt", content: "new" }]] }
      : { calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }, { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command: ["sh", "-c", "exit 0"] } }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const tools = readLog(lab.stateDir, id).filter((record) => record.kind === "tool").map((record) => Object.keys(record).filter((key) => !["run", "seq", "wallTime", "monotonicTime", "historyGap"].includes(key)).sort().map((key) => `${key}=${String(record[key])}`).join(" "));
  assert.deepEqual(tools, ["kind=tool tool=read", "kind=tool tool=write", "kind=tool tool=finish"]);
});

test("a failing check's output leaves no trace in the event log", async (t) => {
  // Owner decision 2026-12-04: the ending record keeps only the outcome and its reason; the output stays in subagents_check.
  const marker = "check-output-marker-4c2e";
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(`echo "tests broke near ${marker}"; exit 1`) }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "failing check to finish");
  assert.equal(snapshot?.state, "failed");
  assert.match(snapshot?.check?.output ?? "", new RegExp(marker), "subagents_check must keep the check output");
  const ending = readLog(lab.stateDir, id).find((record) => record.kind === "transition" && record.to === "failed");
  assert.ok(ending, "the log must state the ending");
  assert.equal(typeof ending.reason, "string");
  const logDir = path.join(lab.stateDir, "logs");
  for (const name of fs.readdirSync(logDir)) {
    assert.equal(fs.readFileSync(path.join(logDir, name), "utf8").includes(marker), false, `${name} holds the check output`);
  }
});


test("an edit of a scoped file whose name is private leaves no trace of the name in the event log", async (t) => {
  const marked = "edit-marker-3f7a.txt";
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["write", { path: marked, content: "new" }]] }
    : { calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }, { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ scope: [marked], check: { command: ["sh", "-c", "exit 0"] } }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const tools = readLog(lab.stateDir, id).filter((record) => record.kind === "tool");
  assert.ok(tools.some((record) => record.tool === "write"), "control: the edit was logged");
  // Ticket 01: a scoped name is private, and the child names the scope's files, so no record names any path.
  assert.deepEqual(readLog(lab.stateDir, id).filter((record) => JSON.stringify(record).includes("edit-marker-3f7a")), []);
});
