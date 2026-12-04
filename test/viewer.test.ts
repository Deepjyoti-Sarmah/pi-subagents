// The viewer process (ticket 15, decision 8), run as a pane would run it: `node src/viewer.ts --events <log> --run <id>`.
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createLab, sh, until, within, writeThenFinish } from "./support/lab.ts";

const VIEWER = path.join(import.meta.dirname, "..", "src", "viewer.ts");
const CLEAR = "\x1b[2J";
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

interface Viewer {
  child: ChildProcessWithoutNullStreams;
  /** The last frame drawn, with its colour codes. */
  frame(): string;
  /** The last frame drawn, as plain text. */
  text(): string;
  exited: Promise<number | null>;
}

function startViewer(t: TestContext, events: string, run: string, ...flags: string[]): Viewer {
  const child = spawn(process.execPath, [VIEWER, "--events", events, "--run", run, ...flags], { stdio: "pipe" });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined && child.pid > 0) process.kill(child.pid, "SIGKILL");
  });
  const frame = () => output.slice(output.lastIndexOf(CLEAR) + CLEAR.length);
  return { child, frame, text: () => frame().replace(ANSI, ""), exited };
}

const eventLog = (stateDir: string) => path.join(stateDir, "logs", "events.jsonl");

test("the viewer shows the agent, scope and counters, one line per tool call, and exits when the run is done", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt\nmore detail", scope: ["a.txt", "b.txt"], check: sh("exit 0") }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const viewer = startViewer(t, eventLog(lab.stateDir), id);
  assert.equal(await within(viewer.exited, "viewer to exit"), 0);
  const text = viewer.text();
  assert.match(text, /writer/);
  assert.doesNotMatch(text, /change a\.txt|more detail/);
  assert.match(text, /scope: 2 paths/);
  assert.doesNotMatch(text, /b\.txt/);
  assert.match(text, /requests 2/);
  assert.match(text, /tokens \d+/);
  assert.match(text, /elapsed \d+s/);
  assert.match(text, /^write$/m);
  assert.doesNotMatch(text, /a\.txt/);
  assert.match(text, /^finish$/m);
  assert.match(viewer.frame(), /\x1b\[32mdone/);
  assert.match(text, /supervisor check passed/);
});

test("a failed run keeps its viewer showing the ending, its reason and where to find the check output", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("echo 'tests broke: 3 failing'; exit 1") }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const viewer = startViewer(t, eventLog(lab.stateDir), id);
  // Owner decision 2026-12-04: the event log holds no check output, so the viewer points at subagents_check.
  await until(() => /check failed — see subagents_check/.test(viewer.text()), "viewer to point at subagents_check", 20_000);
  assert.doesNotMatch(viewer.text(), /tests broke: 3 failing/);
  assert.match(viewer.frame(), /\x1b\[31mfailed/);
  assert.equal(viewer.child.exitCode, null, "a failed run's viewer must stay");
  // Ours, by pid: a kept viewer stays until its pane is closed.
  if (viewer.child.pid !== undefined && viewer.child.pid > 0) process.kill(viewer.child.pid, "SIGKILL");
  await within(viewer.exited, "viewer to be closed");
});

test("with --wait-key a failed run's viewer exits on a key press", async (t) => {
  const lab = await createLab(t, writeThenFinish(), { containment: { allowUncontained: true } });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("echo 'broken'; exit 1") }));
  await within(lab.supervisor.wait([id]), "run to finish");
  const viewer = startViewer(t, eventLog(lab.stateDir), id, "--wait-key");
  await until(() => /press a key/.test(viewer.text()), "viewer to ask for a key", 20_000);
  assert.equal(viewer.child.exitCode, null, "the viewer must wait for the key");
  viewer.child.stdin.write("x");
  assert.equal(await within(viewer.exited, "viewer to exit after the key", 20_000), 0);
});

test("the viewer follows a live log across a rotation", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-viewer-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "events.jsonl");
  const run = randomUUID();
  let seq = 0;
  const line = (fields: Record<string, unknown>) =>
    `${JSON.stringify({ ...fields, run, seq: ++seq, wallTime: Date.now(), monotonicTime: seq })}\n`;
  const counters = { requests: 1, inputTokens: 5, outputTokens: 7, totalTokens: 12, cost: 0, retries: 0, reminders: 0, challenges: 0, repairs: 0, denials: 0, deadlineFires: 0, checkTimeMs: 0 };
  fs.writeFileSync(log, line({ kind: "start", agent: "writer" }) + line({ kind: "tool", tool: "read" }));
  const viewer = startViewer(t, log, run);
  await until(() => /^read$/m.test(viewer.text()), "viewer to show the first call", 20_000);
  // The writer appends, then rotates before the viewer looks again: the line is only in the renamed file.
  fs.appendFileSync(log, line({ kind: "tool", tool: "edit" }));
  fs.renameSync(log, `${log}.1`);
  fs.writeFileSync(log, line({ kind: "transition", event: "released", from: "judging", to: "done", reason: "supervisor check passed", counters }));
  assert.equal(await within(viewer.exited, "viewer to exit", 20_000), 0);
  assert.match(viewer.text(), /^edit$/m);
  assert.match(viewer.text(), /tokens 12/);
});
