import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "tools/live-trial.ts");
function parseJson(text: string): unknown { return JSON.parse(text); }

test("fake-provider dry run checks graders and preserves every raw row", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-trial-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const raw = path.join(directory, "raw.jsonl");
  const result = spawnSync(process.execPath, [entry, "dry-run", "--output", raw], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const parsed = parseJson(result.stdout);
  assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
  assert.ok("controlsPassed" in parsed && typeof parsed.controlsPassed === "number");
  assert.ok("providerRequests" in parsed && typeof parsed.providerRequests === "number");
  assert.ok("rawRows" in parsed && typeof parsed.rawRows === "number");
  assert.ok("retainedRows" in parsed && typeof parsed.retainedRows === "number");
  assert.ok("invalidatedRows" in parsed && typeof parsed.invalidatedRows === "number");
  const controlsPassed = parsed.controlsPassed;
  const providerRequests = parsed.providerRequests;
  const rawRows = parsed.rawRows;
  const retainedRows = parsed.retainedRows;
  const invalidatedRows = parsed.invalidatedRows;
  const rows = fs.readFileSync(raw, "utf8").trim().split("\n").map(parseJson);
  assert.ok(controlsPassed >= 4, "positive and negative grader controls passed");
  assert.equal(providerRequests, 24, "the fake provider received every arm observation");
  assert.equal(rawRows, rows.length);
  assert.equal(retainedRows, rows.length);
  assert.ok(invalidatedRows > 0, "an invalidated run is retained");
  const records = rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null && !Array.isArray(row));
  assert.ok(records.some((row) => row.valid === false && typeof row.invalidReason === "string"), "invalidated rows keep their reason");
  assert.ok(records.some((row) => row.terminalState === "failed" && typeof row.failureReason === "string"), "failed runs keep their terminal state and reason");
  assert.equal(new Set(records.map((row) => row.runId)).size, rows.length, "raw run ids are unique");
});

