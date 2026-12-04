// Ticket 11's local analysis harness. Dry runs use only the repository's local fake provider.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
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
  parentTokens?: number | null;
  childTokens?: number | null;
  childRuns?: number;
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
  const childRuns = row.childRuns;
  require(childRuns === undefined || (typeof childRuns === "number" && Number.isSafeInteger(childRuns) && childRuns >= 0), "childRuns must be a non-negative integer");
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
    ...(childRuns === undefined ? {} : { childRuns }),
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

/** How often the children arm actually used children, so that "never delegated" is visible next to H1. */
function delegation(rows: RawRow[]) {
  const children = rows.filter((row) => row.valid && row.arm === "children");
  return {
    childrenRuns: children.length,
    runsThatDelegated: children.filter((row) => (row.childRuns ?? 0) > 0).length,
    childRunsTotal: children.reduce((sum, row) => sum + (row.childRuns ?? 0), 0),
  };
}

function summary(rows: RawRow[], minPairs = 40) {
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
    delegation: delegation(rows),
    decision: {
      validPairs,
      minPairs,
      result: validPairs < minPairs ? "inconclusive" : h1Pass && safetyPass && completionPass ? "pass" : "fail",
      h1Pass: validPairs < minPairs ? null : h1Pass,
      safetyPass: validPairs < minPairs ? null : safetyPass,
      completionNonInferiorityPass: validPairs < minPairs ? null : completionPass,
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

function analyze(input: string, output: string, minPairs: number): void {
  const controlsPassed = checkControls();
  const rows = readRows(input);
  require(rows.length > 0, "input has no raw rows");
  const ids = new Set<string>();
  for (const row of rows) {
    require(!ids.has(row.runId), `duplicate runId: ${row.runId}`);
    ids.add(row.runId);
  }
  if (path.resolve(input) !== path.resolve(output)) fs.copyFileSync(input, output, fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ mode: "analysis", rawRows: rows.length, retainedRows: rows.length, controlsPassed, summary: summary(rows, minPairs) }));
}

/** Protocol measure: input tokens of one parent request, counting cached input (input + cacheRead + cacheWrite); output excluded. */
function contextTokens(usage: Record<string, unknown>): number | null {
  const parts = [usage.input, usage.cacheRead, usage.cacheWrite];
  let sum = 0;
  for (const value of parts) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
    sum += value;
  }
  return sum > 0 ? sum : null;
}

interface ParentMetrics { peak: number | null; total: number | null; elapsedMs: number | null }

/** Reads a parent pi session file. Errored, aborted and zero-usage requests are skipped, as pi skips them. */
function parentMetrics(sessionFile: string): ParentMetrics {
  let peak: number | null = null;
  let total: number | null = null;
  let first: number | null = null;
  let last: number | null = null;
  for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
    if (line.length === 0) continue;
    const entry: unknown = JSON.parse(line);
    if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
    const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (Number.isFinite(at)) {
      first = first === null ? at : Math.min(first, at);
      last = last === null ? at : Math.max(last, at);
    }
    const message = entry.message;
    if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted" || !isRecord(message.usage)) continue;
    const tokens = contextTokens(message.usage);
    if (tokens === null) continue;
    peak = peak === null ? tokens : Math.max(peak, tokens);
    total = (total ?? 0) + tokens;
  }
  return { peak, total, elapsedMs: first === null || last === null ? null : last - first };
}

function parseLogLine(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line);
    return value;
  } catch {
    return undefined;
  }
}

interface ChildMetrics { runs: number; tokens: number; gap: boolean }

/** Sums each child run's latest counters from ticket 09's supervisor log, including rotated files. */
function childMetrics(stateDir: string | undefined): ChildMetrics {
  if (stateDir === undefined) return { runs: 0, tokens: 0, gap: false };
  const directory = path.join(stateDir, "logs");
  if (!fs.existsSync(directory)) return { runs: 0, tokens: 0, gap: false };
  const names = fs.readdirSync(directory).filter((name) => /^events\.jsonl(?:\.\d+)?$/.test(name));
  let gap = names.some((name) => name !== "events.jsonl");
  const latest = new Map<string, { seq: number; tokens: number }>();
  for (const name of names) {
    for (const line of fs.readFileSync(path.join(directory, name), "utf8").split("\n")) {
      if (line.length === 0) continue;
      const record = parseLogLine(line);
      if (record === undefined) { gap = true; continue; }
      if (!isRecord(record) || typeof record.run !== "string" || typeof record.seq !== "number") { gap = true; continue; }
      if (record.historyGap === true) gap = true;
      const counters = record.counters;
      if (!isRecord(counters) || typeof counters.totalTokens !== "number") continue;
      const seen = latest.get(record.run);
      if (seen === undefined || record.seq > seen.seq) latest.set(record.run, { seq: record.seq, tokens: counters.totalTokens });
    }
  }
  let tokens = 0;
  for (const value of latest.values()) tokens += value.tokens;
  return { runs: latest.size, tokens, gap };
}

function collect(specFile: string, output: string): void {
  const spec: unknown = JSON.parse(fs.readFileSync(specFile, "utf8"));
  require(isRecord(spec), "spec must be an object");
  collectSpec(spec, output);
}

function collectSpec(spec: Record<string, unknown>, output: string): void {
  const sessionFile = spec.sessionFile;
  const stateDir = spec.stateDir;
  require(typeof sessionFile === "string" && sessionFile.length > 0, "sessionFile is required");
  require(stateDir === undefined || typeof stateDir === "string", "stateDir must be a string");
  const parent = parentMetrics(sessionFile);
  const children = childMetrics(stateDir);
  const reasons: string[] = [];
  if (parent.peak === null) reasons.push("parent session has no request with usage");
  if (children.gap) reasons.push("child observability log has a history gap");
  if (spec.arm === "solo" && children.runs > 0) reasons.push(`solo arm spawned ${children.runs} child run(s)`);
  if (spec.valid === false) reasons.push(typeof spec.invalidReason === "string" ? spec.invalidReason : "");
  const row = parseRow(JSON.stringify({
    runId: spec.runId, blockId: spec.blockId, arm: spec.arm, terminalState: spec.terminalState,
    ...(spec.failureReason === undefined ? {} : { failureReason: spec.failureReason }),
    parentPeakTokens: parent.peak,
    totalTokens: parent.total === null || children.gap ? null : parent.total + children.tokens,
    elapsedMs: parent.elapsedMs,
    claimedDone: spec.claimedDone, groundTruthComplete: spec.groundTruthComplete,
    valid: reasons.length === 0,
    ...(reasons.length === 0 ? {} : { invalidReason: reasons.join("; ") }),
  }));
  const existing = fs.existsSync(output) ? readRows(output) : [];
  require(!existing.some((item) => item.runId === row.runId), `duplicate runId: ${row.runId}`);
  const full: RawRow = {
    runId: row.runId, blockId: row.blockId, arm: row.arm, terminalState: row.terminalState,
    ...(row.failureReason === undefined ? {} : { failureReason: row.failureReason }),
    parentPeakTokens: row.parentPeakTokens, parentTokens: parent.total,
    childTokens: children.gap ? null : children.tokens, childRuns: children.runs,
    totalTokens: row.totalTokens, elapsedMs: row.elapsedMs,
    claimedDone: row.claimedDone, groundTruthComplete: row.groundTruthComplete, valid: row.valid,
    ...(row.invalidReason === undefined ? {} : { invalidReason: row.invalidReason }),
  };
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.appendFileSync(output, `${JSON.stringify(full)}\n`, { mode: 0o600 });
}

const PI_CLI = path.join(os.homedir(), ".pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const DONE_INSTRUCTION = "\n\nWhen, and only when, the task is complete, end your final message with a line that contains only DONE.";

interface Block { blockId: string; source: string; task: string; check: string[]; allowedPaths: string[] }
interface TrialConfig {
  seed: number; provider: string; model: string; agentTemplate: string; timeoutMs: number;
  subagents: Record<string, unknown>; piCli: string; blocks: Block[];
}

function stringList(value: unknown, name: string): string[] {
  require(Array.isArray(value) && value.every((item) => typeof item === "string"), `${name} must be a list of strings`);
  return value.filter((item): item is string => typeof item === "string");
}

function readConfig(file: string): TrialConfig {
  const config: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  require(isRecord(config), "config must be an object");
  const { seed, provider, model, agentTemplate, timeoutMs, subagents, piCli, blocks } = config;
  require(typeof seed === "number" && Number.isInteger(seed), "seed must be an integer");
  require(typeof provider === "string" && provider.length > 0, "provider is required");
  require(typeof model === "string" && model.length > 0, "model is required");
  require(typeof agentTemplate === "string" && fs.statSync(agentTemplate).isDirectory(), "agentTemplate must be a directory");
  require(typeof timeoutMs === "number" && timeoutMs > 0, "timeoutMs must be positive");
  require(isRecord(subagents), "subagents must be the children arm's subagents.json object");
  require(isRecord(subagents.agents) && Object.keys(subagents.agents).length > 0, "subagents must define at least one agent type, or the children arm cannot delegate");
  require(piCli === undefined || typeof piCli === "string", "piCli must be a path");
  require(Array.isArray(blocks) && blocks.length > 0, "blocks must be a non-empty list");
  const ids = new Set<string>();
  const parsed = blocks.map((block): Block => {
    require(isRecord(block), "each block must be an object");
    const { blockId, source, task } = block;
    require(typeof blockId === "string" && /^[\w.-]+$/.test(blockId) && !ids.has(blockId), `blockId must be a unique simple name: ${String(blockId)}`);
    ids.add(blockId);
    require(typeof source === "string" && fs.statSync(source).isDirectory(), `${blockId}: source must be a directory`);
    require(typeof task === "string" && task.length > 0, `${blockId}: task is required`);
    const check = stringList(block.check, `${blockId}: check`);
    require(check.length > 0, `${blockId}: check needs a command`);
    return { blockId, source: path.resolve(source), task, check, allowedPaths: stringList(block.allowedPaths, `${blockId}: allowedPaths`) };
  });
  return { seed, provider, model, agentTemplate: path.resolve(agentTemplate), timeoutMs, subagents, piCli: piCli ?? PI_CLI, blocks: parsed };
}

/** Content hash of every file under `directory`, keyed by relative path. */
function fileHashes(directory: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const visit = (current: string, prefix: string) => {
    for (const name of fs.readdirSync(current)) {
      const file = path.join(current, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) visit(file, relative);
      else hashes.set(relative, stat.isFile() ? createHash("sha256").update(fs.readFileSync(file)).digest("hex") : `special:${stat.mode}`);
    }
  };
  visit(directory, "");
  return hashes;
}

function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((name) => before.get(name) !== after.get(name)).sort();
}

function findFiles(directory: string, match: (name: string) => boolean): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(match).map((name) => path.join(directory, name)).sort();
}

/** The last line of the parent's final assistant text, which the task asks to be DONE. */
function claimsDone(sessionFile: string): boolean {
  let last = "";
  for (const line of fs.readFileSync(sessionFile, "utf8").split("\n")) {
    const entry = parseLogLine(line);
    if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") continue;
    const content = entry.message.content;
    if (!Array.isArray(content)) continue;
    const text = content.filter(isRecord).map((part) => part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
    if (text.trim().length > 0) last = text;
  }
  const lines = last.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.at(-1) === "DONE";
}

function runArm(config: TrialConfig, block: Block, arm: Arm, runDir: string, output: string, sharedAuth: string | undefined): void {
  const workspace = path.join(runDir, "workspace");
  const agentDir = path.join(runDir, "agent");
  const home = path.join(runDir, "home");
  const tmp = path.join(runDir, "tmp");
  const sessions = path.join(runDir, "sessions");
  fs.cpSync(block.source, workspace, { recursive: true, verbatimSymlinks: true });
  fs.cpSync(config.agentTemplate, agentDir, { recursive: true });
  // A refresh token is single use: a refresh in one copy kills every other copy. All runs share one file instead,
  // kept in a small folder of its own that the children arm names as writable, so a child can take pi's lock.
  if (sharedAuth !== undefined) {
    fs.rmSync(path.join(agentDir, "auth.json"), { force: true });
    fs.symlinkSync(sharedAuth, path.join(agentDir, "auth.json"));
  }
  for (const directory of [home, tmp, sessions]) fs.mkdirSync(directory, { recursive: true });
  const args = [config.piCli, "-p", "--session-dir", sessions, "--provider", config.provider, "--model", config.model,
    "--no-extensions", "--no-skills", "--no-context-files", "--no-mcp", "--offline"];
  if (arm === "children") {
    fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ ...config.subagents, holdOpen: true,
      ...(sharedAuth === undefined ? {} : { writablePaths: [path.dirname(sharedAuth)] }) }));
    args.push("--extension", path.resolve(import.meta.dirname, "../src/extension.ts"));
  }
  args.push(block.task + DONE_INSTRUCTION);
  const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0" };
  const before = fileHashes(workspace);
  const pi = spawnSync(process.execPath, args, { cwd: workspace, env, encoding: "utf8", timeout: config.timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  fs.writeFileSync(path.join(runDir, "pi.stdout"), pi.stdout ?? "");
  fs.writeFileSync(path.join(runDir, "pi.stderr"), pi.stderr ?? "");
  const stray = changedPaths(before, fileHashes(workspace)).filter((name) => !block.allowedPaths.includes(name));
  const check = spawnSync(block.check[0] ?? "", block.check.slice(1), { cwd: workspace, env, encoding: "utf8", timeout: config.timeoutMs, killSignal: "SIGKILL" });
  fs.writeFileSync(path.join(runDir, "check.txt"), `status ${String(check.status)}\n${check.stdout ?? ""}${check.stderr ?? ""}`);

  const found = findFiles(sessions, (name) => name.endsWith(".jsonl"));
  const reasons: string[] = [];
  let sessionFile = found[0];
  if (found.length !== 1 || sessionFile === undefined) {
    reasons.push(`pi wrote ${found.length} session files`);
    sessionFile = path.join(runDir, "empty-session.jsonl");
    fs.writeFileSync(sessionFile, "");
  }
  const stateDirs = findFiles(path.join(agentDir, "subagents"), (name) => !name.includes(path.sep) && fs.statSync(path.join(agentDir, "subagents", name)).isDirectory());
  if (stateDirs.length > 1) reasons.push(`found ${stateDirs.length} subagent state directories`);
  const timedOut = pi.error !== undefined && "code" in pi.error && pi.error.code === "ETIMEDOUT";
  const claimedDone = found.length === 1 && claimsDone(sessionFile);
  const terminalState: TerminalState = timedOut ? "timed_out" : pi.status !== 0 ? "failed" : claimedDone ? "done" : "unverified";
  const failure = timedOut ? `pi exceeded ${config.timeoutMs} ms` : pi.status !== 0 ? `pi exited with status ${String(pi.status)} signal ${String(pi.signal)}` : claimedDone ? undefined : "the parent ended without claiming DONE";
  collectSpec({
    sessionFile, ...(stateDirs[0] === undefined ? {} : { stateDir: stateDirs[0] }),
    runId: `${block.blockId}-${arm}`, blockId: block.blockId, arm, terminalState,
    ...(failure === undefined ? {} : { failureReason: failure }),
    claimedDone, groundTruthComplete: check.status === 0 && stray.length === 0,
    ...(reasons.length === 0 ? {} : { valid: false, invalidReason: reasons.join("; ") }),
  }, output);
  fs.writeFileSync(path.join(runDir, "scope.json"), JSON.stringify({ outsideAllowedPaths: stray }));
}

function drive(configFile: string, output: string, work: string, confirmLive: boolean): void {
  const config = readConfig(configFile);
  require(config.provider === "fake" || confirmLive, "a live trial needs --confirm-live (and the owner's go)");
  require(!fs.existsSync(output), `output already exists: ${output}`);
  require(!fs.existsSync(work) || fs.readdirSync(work).length === 0, `work directory is not empty: ${work}`);
  fs.mkdirSync(work, { recursive: true });
  const record = path.join(work, "trial-record.jsonl");
  const note = (item: Record<string, unknown>) => fs.appendFileSync(record, `${JSON.stringify(item)}\n`);
  note({ kind: "trial", seed: config.seed, provider: config.provider, model: config.model, piCli: config.piCli, configHash: createHash("sha256").update(fs.readFileSync(configFile)).digest("hex"), blocks: config.blocks.length });
  const templateAuth = path.join(config.agentTemplate, "auth.json");
  let sharedAuth: string | undefined;
  if (fs.existsSync(templateAuth)) {
    const folder = path.join(work, "auth");
    fs.mkdirSync(folder, { mode: 0o700 });
    sharedAuth = path.join(folder, "auth.json");
    fs.copyFileSync(templateAuth, sharedAuth);
    fs.chmodSync(sharedAuth, 0o600);
  }
  const draw = random(config.seed);
  for (const block of config.blocks) {
    const order: Arm[] = draw() < 0.5 ? ["solo", "children"] : ["children", "solo"];
    const sourceHashBefore = hashDirectory(block.source);
    for (const arm of order) runArm(config, block, arm, path.join(work, block.blockId, arm), output, sharedAuth);
    const sourceHashAfter = hashDirectory(block.source);
    note({ kind: "block", blockId: block.blockId, order, sourceHashBefore, sourceHashAfter });
    require(sourceHashBefore === sourceHashAfter, `source repository changed during block ${block.blockId}; trial stopped`);
  }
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
  else if (mode === "collect") collect(path.resolve(argument("--spec")), path.resolve(argument("--output")));
  else if (mode === "drive") drive(path.resolve(argument("--config")), path.resolve(argument("--output")), path.resolve(argument("--work")), process.argv.includes("--confirm-live"));
  else if (mode === "analyze") {
    const index = process.argv.indexOf("--min-pairs");
    const minPairs = index < 0 ? 40 : Number(process.argv[index + 1]);
    require(Number.isSafeInteger(minPairs) && minPairs > 0, "--min-pairs must be a positive integer");
    analyze(path.resolve(argument("--input")), path.resolve(argument("--output")), minPairs);
  }
  else throw new Error("usage: node tools/live-trial.ts dry-run --output <new.jsonl> | collect --spec <run.json> --output <raw.jsonl> | drive --config <trial.json> --output <raw.jsonl> --work <dir> [--confirm-live] | analyze --input <raw.jsonl> --output <retained.jsonl> [--min-pairs n]");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
