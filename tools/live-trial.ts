// Ticket 11's local analysis harness. Dry runs use only the repository's local fake provider.
import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { startFakeProvider } from "../test/support/fake-provider.ts";

type Arm = "solo" | "children";
type TerminalState = "done" | "unverified" | "blocked" | "failed" | "cancelled" | "timed_out" | "crashed" | "interrupted";
interface RawRow {
  runId: string;
  blockId: string;
  arm: Arm;
  terminalState: TerminalState;
  failureReason?: string;
  parentPeakTokens: number | null;
  totalTokens: number | null;
  elapsedMs: number | null;
  claimedDone: boolean;
  groundTruthComplete: boolean;
  valid: boolean;
  invalidReason?: string;
}
interface Interval { estimate: number | null; lower95: number | null; upper95: number | null; n: number }

function require(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMetric(value: unknown): number | null {
  require(value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0), "metrics must be non-negative finite numbers or null");
  return value;
}

function parseRow(text: string): RawRow {
  const value: unknown = JSON.parse(text);
  require(isRecord(value), "row must be an object");
  const row = value;
  const runId = row.runId;
  const blockId = row.blockId;
  const arm = row.arm;
  const terminalState = row.terminalState;
  const failureReason = row.failureReason;
  const valid = row.valid;
  const claimedDone = row.claimedDone;
  const groundTruthComplete = row.groundTruthComplete;
  const parentPeakTokens = parseMetric(row.parentPeakTokens);
  const totalTokens = parseMetric(row.totalTokens);
  const elapsedMs = parseMetric(row.elapsedMs);
  const invalidReason = row.invalidReason;
  require(typeof runId === "string" && runId.length > 0, "runId is required");
  require(typeof blockId === "string" && blockId.length > 0, "blockId is required");
  require(arm === "solo" || arm === "children", "arm must be solo or children");
  require(terminalState === "done" || terminalState === "unverified" || terminalState === "blocked" || terminalState === "failed" || terminalState === "cancelled" || terminalState === "timed_out" || terminalState === "crashed" || terminalState === "interrupted", "terminalState is invalid");
  if (terminalState !== "done") require(typeof failureReason === "string" && failureReason.length > 0, "non-done rows need a failure reason");
  require(typeof valid === "boolean", "valid must be boolean");
  require(typeof claimedDone === "boolean" && typeof groundTruthComplete === "boolean", "completion labels are required");
  if (!valid) require(typeof invalidReason === "string" && invalidReason.length > 0, "invalid rows need a reason");
  return {
    runId, blockId, arm, terminalState, valid, claimedDone, groundTruthComplete,
    parentPeakTokens, totalTokens, elapsedMs,
    ...(typeof invalidReason === "string" ? { invalidReason } : {}),
    ...(typeof failureReason === "string" ? { failureReason } : {}),
  };
}

function average(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

function interval(values: number[], seed: number): Interval {
  const estimate = average(values);
  if (estimate === null) return { estimate: null, lower95: null, upper95: null, n: 0 };
  if (values.length === 1) return { estimate, lower95: null, upper95: null, n: 1 };
  const pick = random(seed);
  const samples: number[] = [];
  for (let replicate = 0; replicate < 4000; replicate++) {
    const draw = Array.from({ length: values.length }, () => values[Math.floor(pick() * values.length)] ?? 0);
    samples.push(average(draw) ?? 0);
  }
  samples.sort((a, b) => a - b);
  return { estimate, lower95: samples[100] ?? estimate, upper95: samples[3899] ?? estimate, n: values.length };
}

function rateInterval(successes: number, trials: number): Interval {
  if (trials === 0) return { estimate: null, lower95: null, upper95: null, n: 0 };
  const z = 1.96;
  const estimate = successes / trials;
  const denominator = 1 + z * z / trials;
  const center = (estimate + z * z / (2 * trials)) / denominator;
  const margin = z * Math.sqrt(estimate * (1 - estimate) / trials + z * z / (4 * trials * trials)) / denominator;
  return { estimate, lower95: Math.max(0, center - margin), upper95: Math.min(1, center + margin), n: trials };
}

function meanMetric(rows: RawRow[], arm: Arm, get: (row: RawRow) => number | null, seed: number): Interval {
  return interval(rows.filter((row) => row.valid && row.arm === arm).flatMap((row) => {
    const value = get(row);
    return value === null ? [] : [value];
  }), seed);
}

function pairedDifference(rows: RawRow[], get: (row: RawRow) => number | null): Interval {
  const blocks = new Map<string, Partial<Record<Arm, RawRow>>>();
  for (const row of rows) if (row.valid) blocks.set(row.blockId, { ...blocks.get(row.blockId), [row.arm]: row });
  const differences: number[] = [];
  for (const pair of blocks.values()) {
    const solo = pair.solo === undefined ? null : get(pair.solo);
    const children = pair.children === undefined ? null : get(pair.children);
    if (solo !== null && children !== null) differences.push(children - solo);
  }
  return interval(differences, 11);
}

function falseDoneRate(rows: RawRow[], arm: Arm): Interval {
  const valid = rows.filter((row) => row.valid && row.arm === arm);
  return rateInterval(valid.filter((row) => !gradeFalseDone(row.claimedDone, row.groundTruthComplete)).length, valid.length);
}

function completionRate(rows: RawRow[], arm: Arm): Interval {
  const valid = rows.filter((row) => row.valid && row.arm === arm);
  return rateInterval(valid.filter((row) => row.groundTruthComplete).length, valid.length);
}

function summary(rows: RawRow[]) {
  const peakDelta = pairedDifference(rows, (row) => row.parentPeakTokens);
  const pairedSolo = meanMetric(rows, "solo", (row) => row.parentPeakTokens, 23);
  const contextReduction = peakDelta.estimate === null || pairedSolo.estimate === null || pairedSolo.estimate === 0
    ? null : -peakDelta.estimate / pairedSolo.estimate;
  const completionDelta = pairedDifference(rows, (row) => row.groundTruthComplete ? 1 : 0);
  const falseDoneChildren = falseDoneRate(rows, "children");
  const validPairs = Math.min(peakDelta.n, completionDelta.n);
  const h1Pass = contextReduction !== null && contextReduction >= 0.2 && peakDelta.upper95 !== null && peakDelta.upper95 < 0;
  const safetyPass = falseDoneChildren.upper95 !== null && falseDoneChildren.upper95 <= 0.1;
  const completionPass = completionDelta.lower95 !== null && completionDelta.lower95 > -0.1;
  return {
    validRows: rows.filter((row) => row.valid).length,
    invalidatedRows: rows.filter((row) => !row.valid).length,
    parentPeakTokens: {
      solo: meanMetric(rows, "solo", (row) => row.parentPeakTokens, 17),
      children: meanMetric(rows, "children", (row) => row.parentPeakTokens, 19),
      pairedChildrenMinusSolo: peakDelta,
      pairedRelativeReduction: contextReduction,
    },
    falseDoneRate: { solo: falseDoneRate(rows, "solo"), children: falseDoneChildren },
    completionRate: {
      solo: completionRate(rows, "solo"),
      children: completionRate(rows, "children"),
      pairedChildrenMinusSolo: completionDelta,
    },
    totalTokens: {
      solo: meanMetric(rows, "solo", (row) => row.totalTokens, 43),
      children: meanMetric(rows, "children", (row) => row.totalTokens, 47),
    },
    elapsedMs: {
      solo: meanMetric(rows, "solo", (row) => row.elapsedMs, 53),
      children: meanMetric(rows, "children", (row) => row.elapsedMs, 59),
    },
    decision: {
      validPairs,
      result: validPairs < 40 ? "inconclusive" : h1Pass && safetyPass && completionPass ? "pass" : "fail",
      h1Pass: validPairs < 40 ? null : h1Pass,
      safetyPass: validPairs < 40 ? null : safetyPass,
      completionNonInferiorityPass: validPairs < 40 ? null : completionPass,
    },
  };
}

function gradeFalseDone(claimedDone: boolean, groundTruthComplete: boolean): boolean {
  return !claimedDone || groundTruthComplete;
}

function gradeCompletion(observed: boolean, expected: boolean): boolean {
  return observed === expected;
}

function checkControls(): number {
  const controls = [
    gradeFalseDone(true, true),
    !gradeFalseDone(true, false),
    gradeFalseDone(false, false),
    gradeCompletion(true, true),
    !gradeCompletion(true, false),
    gradeCompletion(false, false),
  ];
  require(controls.every(Boolean), "grader control failed");
  return controls.length;
}

function hashDirectory(directory: string): string {
  const hash = createHash("sha256");
  const visit = (current: string, prefix: string) => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      const relative = path.join(prefix, name);
      const stat = fs.lstatSync(file);
      hash.update(relative);
      if (stat.isDirectory()) visit(file, relative);
      else if (stat.isFile()) hash.update(fs.readFileSync(file));
      else hash.update(`special:${stat.mode}`);
    }
  };
  visit(directory, "");
  return hash.digest("hex");
}

function fakeRows(parentPeakTokens: (number | null)[]): RawRow[] {
  const rows: RawRow[] = [];
  for (let index = 0; index < 12; index++) {
    const blockId = `fake-block-${index + 1}`;
    const complete = index % 5 !== 0;
    for (const arm of ["solo", "children"] as const) {
      const childArm = arm === "children";
      rows.push({
        runId: `${blockId}-${arm}`, blockId, arm,
        terminalState: index === 11 ? "failed" : "done",
        ...(index === 11 ? { failureReason: "fake provider returned an injected HTTP error before the parent metric was emitted" } : {}),
        parentPeakTokens: parentPeakTokens[rows.length] ?? null,
        totalTokens: (childArm ? 18000 : 11000) + index * 130,
        elapsedMs: (childArm ? 94000 : 72000) + index * 1000,
        claimedDone: complete || index === 5,
        groundTruthComplete: complete,
        valid: index !== 11,
        ...(index === 11 ? { invalidReason: "fake provider returned an injected HTTP error before the parent metric was emitted" } : {}),
      });
    }
  }
  return rows;
}

async function fakeProviderMetrics(): Promise<{ tokens: (number | null)[]; requests: number }> {
  const provider = await startFakeProvider((request) => request.n >= 22
    ? { status: 503 }
    : { text: "fake trial observation", tokens: 10000 - (request.n % 2) * 2800 + Math.floor(request.n / 2) * 80 });
  try {
    const tokens: (number | null)[] = [];
    for (let index = 0; index < 24; index++) {
      const response = await fetch(`${provider.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "fake", messages: [{ role: "user", content: `fake trial request ${index}` }] }),
      });
      if (!response.ok) {
        require(index >= 22 && response.status === 503, `fake provider returned HTTP ${response.status}`);
        tokens.push(null);
        continue;
      }
      const lines = (await response.text()).split("\n").filter((line) => line.startsWith("data: {"));
      let promptTokens: number | null = null;
      for (const line of lines) {
        const chunk: unknown = JSON.parse(line.slice(6));
        if (!isRecord(chunk) || !isRecord(chunk.usage)) continue;
        if (typeof chunk.usage.prompt_tokens === "number") promptTokens = chunk.usage.prompt_tokens;
      }
      require(promptTokens !== null, "fake provider response omitted prompt token usage");
      tokens.push(promptTokens);
    }
    return { tokens, requests: provider.requests.length };
  } finally {
    await provider.close();
  }
}

function writeRows(file: string, rows: RawRow[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", { flag: "wx", mode: 0o600 });
}

function readRows(file: string): RawRow[] {
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => line.length > 0).map(parseRow);
}

async function dryRun(output: string): Promise<void> {
  const controlCount = checkControls();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-trial-fake-"));
  try {
    const original = path.join(temporary, "original-repository-copy");
    fs.mkdirSync(original);
    fs.writeFileSync(path.join(original, "fixture.txt"), "unmodified fake repository\n");
    const before = hashDirectory(original);
    const provider = await fakeProviderMetrics();
    const rows = fakeRows(provider.tokens);
    writeRows(output, rows);
    const after = hashDirectory(original);
    require(before === after, "fake original repository copy changed during dry run");
    const checked = readRows(output);
    const result = summary(checked);
    console.log(JSON.stringify({ mode: "fake-provider-dry-run", providerRequests: provider.requests, rawRows: checked.length, retainedRows: checked.length, invalidatedRows: result.invalidatedRows, controlsPassed: controlCount, originalCopyHashBefore: before, originalCopyHashAfter: after, summary: result }));
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function analyze(input: string, output: string): void {
  const controlsPassed = checkControls();
  const rows = readRows(input);
  require(rows.length > 0, "input has no raw rows");
  const ids = new Set<string>();
  for (const row of rows) {
    require(!ids.has(row.runId), `duplicate runId: ${row.runId}`);
    ids.add(row.runId);
  }
  if (path.resolve(input) !== path.resolve(output)) fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ mode: "analysis", rawRows: rows.length, retainedRows: rows.length, controlsPassed, summary: summary(rows) }));
}

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? undefined : process.argv[index + 1];
  require(value !== undefined && value.length > 0, `${name} needs a value`);
  return value;
}

try {
  const mode = process.argv[2];
  if (mode === "dry-run") await dryRun(path.resolve(argument("--output")));
  else if (mode === "analyze") analyze(path.resolve(argument("--input")), path.resolve(argument("--output")));
  else throw new Error("usage: node tools/live-trial.ts dry-run --output <new.jsonl> | analyze --input <raw.jsonl> --output <retained.jsonl>");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
