import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "tools/live-trial.ts");

function usage(input: number, output: number, cacheRead: number, totalTokens: number): Record<string, unknown> {
  return { input, output, cacheRead, cacheWrite: 0, totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

function assistant(id: string, at: string, value: Record<string, unknown>, stopReason = "stop"): Record<string, unknown> {
  return { type: "message", id, parentId: null, timestamp: at, message: { role: "assistant", content: [], stopReason, usage: value } };
}

function counters(totalTokens: number): Record<string, number> {
  return { requests: 1, inputTokens: totalTokens, outputTokens: 0, totalTokens, cost: 0, retries: 0, reminders: 0, challenges: 0, repairs: 0, denials: 0, deadlineFires: 0, checkTimeMs: 0 };
}

interface Fixture { directory: string; session: string; stateDir: string; output: string }

function fixture(t: { after(fn: () => void): void }): Fixture {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-trial-collect-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const session = path.join(directory, "parent.jsonl");
  const entries = [
    { type: "session", version: 3, id: "s1", timestamp: "2026-11-30T10:00:00.000Z", cwd: directory },
    { type: "message", id: "u1", parentId: null, timestamp: "2026-11-30T10:00:01.000Z", message: { role: "user", content: "go" } },
    assistant("a1", "2026-11-30T10:00:05.000Z", usage(900, 100, 0, 1000)),
    assistant("a2", "2026-11-30T10:00:09.000Z", usage(200, 50, 2000, 2250)),
    // An errored request (input 9999) carries no usable usage and must not count toward the peak.
    assistant("a3", "2026-11-30T10:00:10.000Z", usage(9999, 0, 0, 9999), "error"),
    assistant("a4", "2026-11-30T10:01:01.000Z", usage(1500, 100, 0, 0)),
  ];
  fs.writeFileSync(session, entries.map((item) => JSON.stringify(item)).join("\n") + "\n");
  const stateDir = path.join(directory, "state");
  fs.mkdirSync(path.join(stateDir, "logs"), { recursive: true });
  return { directory, session, stateDir, output: path.join(directory, "rows.jsonl") };
}

function writeLog(stateDir: string, records: Record<string, unknown>[]): void {
  fs.writeFileSync(path.join(stateDir, "logs", "events.jsonl"), records.map((item) => JSON.stringify(item)).join("\n") + "\n");
}

function logRecord(run: string, seq: number, total: number | undefined, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { run, seq, wallTime: seq, monotonicTime: seq, kind: "transition", event: "e", from: "a", to: "b", ...(total === undefined ? {} : { counters: counters(total) }), ...extra };
}

function collect(f: Fixture, spec: Record<string, unknown>): { status: number | null; stderr: string; rows: Record<string, unknown>[] } {
  const specFile = path.join(f.directory, `spec-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(specFile, JSON.stringify({ sessionFile: f.session, stateDir: f.stateDir, ...spec }));
  const result = spawnSync(process.execPath, [entry, "collect", "--spec", specFile, "--output", f.output], { cwd: root, encoding: "utf8" });
  const rows = fs.existsSync(f.output) ? fs.readFileSync(f.output, "utf8").trim().split("\n").map((line): Record<string, unknown> => {
    const value: unknown = JSON.parse(line);
    assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
    return { ...value };
  }) : [];
  return { status: result.status, stderr: result.stderr, rows };
}

const base = { blockId: "b1", terminalState: "done", claimedDone: true, groundTruthComplete: true };

test("collect turns a parent session and child counters into one raw row", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, [logRecord("r1", 1, 100), logRecord("r1", 2, 700), logRecord("r2", 1, 300)]);
  const result = collect(f, { ...base, runId: "b1-children", arm: "children" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.rows, [{
    runId: "b1-children", blockId: "b1", arm: "children", terminalState: "done",
    parentPeakTokens: 2200, parentTokens: 4600, childTokens: 1000, childRuns: 2,
    totalTokens: 5600, elapsedMs: 60000, claimedDone: true, groundTruthComplete: true, valid: true,
  }]);
});

test("collect appends rows and refuses a duplicate run id", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, []);
  assert.equal(collect(f, { ...base, runId: "b1-solo", arm: "solo" }).status, 0);
  const again = collect(f, { ...base, runId: "b1-solo", arm: "solo" });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /duplicate runId: b1-solo/);
  assert.equal(again.rows.length, 1);
});

test("a solo run that spawned children is kept but invalid, with the reason", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, [logRecord("r1", 1, 50)]);
  const result = collect(f, { ...base, runId: "b1-solo", arm: "solo" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows[0]?.valid, false);
  assert.equal(result.rows[0]?.invalidReason, "solo arm spawned 1 child run(s)");
});

test("a gap in the child log invalidates the row instead of undercounting", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, [logRecord("r1", 1, 50), logRecord("r1", 2, undefined, { historyGap: true })]);
  const result = collect(f, { ...base, runId: "b1-children", arm: "children" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows[0]?.valid, false);
  assert.equal(result.rows[0]?.invalidReason, "child observability log has a history gap");
});

test("a session with no usable parent request has no peak and is invalid", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, []);
  fs.writeFileSync(f.session, JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-11-30T10:00:00.000Z", cwd: f.directory }) + "\n");
  const result = collect(f, { ...base, runId: "b1-solo", arm: "solo", terminalState: "failed", failureReason: "provider unreachable", claimedDone: false, groundTruthComplete: false });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.rows[0]?.parentPeakTokens, null);
  assert.equal(result.rows[0]?.valid, false);
  assert.equal(result.rows[0]?.invalidReason, "parent session has no request with usage");
  assert.equal(result.rows[0]?.failureReason, "provider unreachable");
});

test("collected rows are accepted by analyze", (t) => {
  const f = fixture(t);
  writeLog(f.stateDir, []);
  assert.equal(collect(f, { ...base, runId: "b1-solo", arm: "solo" }).status, 0);
  writeLog(f.stateDir, [logRecord("r1", 1, 10)]);
  assert.equal(collect(f, { ...base, runId: "b1-children", arm: "children" }).status, 0);
  const retained = path.join(f.directory, "retained.jsonl");
  const result = spawnSync(process.execPath, [entry, "analyze", "--input", f.output, "--output", retained], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"rawRows":2/);
});
