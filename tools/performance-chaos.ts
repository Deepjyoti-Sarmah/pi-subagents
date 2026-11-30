import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { createSupervisor } from "../src/supervisor.ts";
import { budgetViolations, performanceBudgets } from "../src/schema/performance-budgets.ts";
import { startFakeProvider, type Reply } from "../test/support/fake-provider.ts";

const SCENARIOS = ["latency", "rate429", "server500", "cutStream", "kill", "hang", "diskError"] as const;
type Scenario = typeof SCENARIOS[number];
const PI_CLI = path.join(os.homedir(), ".pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

interface Options {
  planOnly: boolean;
  seed: number;
  runs: number;
}

function parseOptions(args: readonly string[]): Options {
  let planOnly = false;
  let seed = 10;
  let runs = 200;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--plan-only") planOnly = true;
    else if (arg === "--seed" || arg === "--runs") {
      const raw = args[index + 1];
      const value = Number(raw);
      if (raw === undefined || !Number.isSafeInteger(value) || value < 1) throw new Error(`${arg} requires a positive integer`);
      if (arg === "--seed") seed = value;
      else runs = value;
      index += 1;
    } else throw new Error(`unknown option: ${arg}`);
  }
  return { planOnly, seed, runs };
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function scenarioPlan(seed: number, runs: number): Scenario[] {
  const plan = Array.from({ length: runs }, (_, index) => SCENARIOS[index % SCENARIOS.length] ?? "latency");
  const next = random(seed);
  for (let index = plan.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1));
    const current = plan[index] ?? "latency";
    plan[index] = plan[other] ?? "latency";
    plan[other] = current;
  }
  return plan;
}

function planSummary(seed: number, plan: readonly Scenario[]): { seed: number; runs: number; counts: Record<Scenario, number>; sample: readonly Scenario[] } {
  const counts: Record<Scenario, number> = {
    latency: 0, rate429: 0, server500: 0, cutStream: 0, kill: 0, hang: 0, diskError: 0,
  };
  for (const scenario of plan) counts[scenario] += 1;
  return { seed, runs: plan.length, counts, sample: plan.slice(0, 10) };
}

function toolReply(writeSent: boolean): Reply {
  if (!writeSent) return { calls: [["write", { path: "chaos.txt", content: "chaos" }]] };
  return { calls: [["finish", { status: "done", summary: "wrote chaos.txt", evidence: "supervisor check" }]] };
}

async function runChaos(seed: number, plan: readonly Scenario[]): Promise<void> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-subagents-ticket10-"));
  const root = path.join(directory, "root");
  const agentDir = path.join(directory, "agent");
  const stateDir = path.join(directory, "state");
  const home = path.join(directory, "home");
  const tmp = path.join(directory, "tmp");
  for (const name of [root, agentDir, home, tmp]) await fs.mkdir(name);
  await fs.writeFile(path.join(root, "a.txt"), "old");
  let scenario: Scenario = "latency";
  let requestInRun = 0;
  let writeSent = false;
  let releaseDiskFault: () => void = () => {};
  const provider = await startFakeProvider(async () => {
    requestInRun += 1;
    if (scenario === "latency" && requestInRun === 1) await new Promise((resolve) => setTimeout(resolve, 40));
    if (scenario === "rate429" && requestInRun === 1) return { status: 429 };
    if (scenario === "server500" && requestInRun === 1) return { status: 500 };
    if (scenario === "cutStream" && requestInRun === 1) return { truncated: true };
    if (scenario === "kill" || scenario === "hang") return { hang: true };
    if (scenario === "diskError" && requestInRun === 1) {
      await new Promise<void>((resolve) => { releaseDiskFault = resolve; });
    }
    const reply = toolReply(writeSent);
    writeSent = true;
    return reply;
  }).catch(async (error: unknown) => {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  });
  await fs.writeFile(path.join(agentDir, "models.json"), JSON.stringify({ providers: {
    fake: { baseUrl: provider.baseUrl, apiKey: "x", api: "openai-completions", models: [{ id: "fake" }] },
  } }));
  const supervisor = await createSupervisor({
    stateDir,
    pi: [process.execPath, PI_CLI],
    agents: { writer: { model: "fake/fake", tools: ["read", "write"] } },
    env: { HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
    deadlines: { firstResponseMs: 15_000, idleMs: 3_000, toolMs: 5000, wallMs: 30_000 },
  }).catch(async (error: unknown) => {
    await provider.close();
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  });
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const result: {
    run: number; id: string; scenario: Scenario; state: string; spawnMs: number; cpuMs: number;
    rssBytes: number; childActivityEvents: number; providerRequests: number; load1: number; memAvailableKb: number;
  }[] = [];
  try {
    for (const [index, selected] of plan.entries()) {
      scenario = selected;
      requestInRun = 0;
      writeSent = false;
      releaseDiskFault = () => {};
      const firstRequest = provider.requests.length;
      const beforeCpu = process.cpuUsage();
      const beforeSpawn = performance.now();
      const accepted = await supervisor.spawn({
        agent: "writer", task: `ticket10-${seed}-${index}`, root, check: { command: ["sh", "-c", "grep -q chaos chaos.txt"] },
      });
      const spawnMs = performance.now() - beforeSpawn;
      if (scenario === "kill" || scenario === "hang" || scenario === "diskError") {
        await within(provider.arrived(firstRequest), 30_000, `provider request for run ${index}`);
        if (scenario === "diskError") {
          const logFile = path.join(stateDir, "logs", "events.jsonl");
          await fs.rename(logFile, `${logFile}.faulted`);
          await fs.mkdir(logFile);
          releaseDiskFault();
        } else if (scenario === "kill") {
          await supervisor.cancel([accepted.id]);
        }
      }
      const [snapshot] = await supervisor.wait([accepted.id], { timeoutMs: 60_000 });
      if (!snapshot || !["done", "failed", "cancelled", "timed_out", "crashed", "unverified", "blocked", "interrupted"].includes(snapshot.state)) {
        throw new Error(`run ${index} did not reach one terminal state`);
      }
      const usage = process.cpuUsage(beforeCpu);
      result.push({
        run: index, id: accepted.id, scenario: selected, state: snapshot.state, spawnMs,
        cpuMs: (usage.user + usage.system) / 1000,
        rssBytes: process.memoryUsage().rss,
        childActivityEvents: snapshot.liveness.activityCount,
        providerRequests: requestInRun,
        load1: os.loadavg()[0] ?? 0,
        memAvailableKb: await readMemAvailableKb(),
      });
      if (scenario === "diskError") {
        const logFile = path.join(stateDir, "logs", "events.jsonl");
        await fs.rm(logFile, { recursive: true, force: true });
        await fs.rename(`${logFile}.faulted`, logFile);
      }
      if (supervisor.doctor().orphans.length !== 0) throw new Error(`run ${index} left an orphan`);
    }
    const summary = planSummary(seed, plan);
    const logs = await fs.readFile(path.join(stateDir, "logs", "events.jsonl"), "utf8").catch(() => "");
    const lines = logs.trim().split("\n").filter(Boolean).map(parseLogLine).filter(isLogLine);
    const terminalCounts = new Map<string, number>();
    for (const line of lines) if (line.to && ["done", "unverified", "blocked", "failed", "cancelled", "timed_out", "crashed", "interrupted"].includes(line.to)) {
      terminalCounts.set(line.run ?? "", (terminalCounts.get(line.run ?? "") ?? 0) + 1);
    }
    const records = supervisor.list();
    const diskFaultRunIds = new Set(result.filter((run) => run.scenario === "diskError").map((run) => run.id));
    if (records.length !== plan.length || records.some((run) => {
      const count = terminalCounts.get(run.id) ?? 0;
      return count > 1 || (!diskFaultRunIds.has(run.id) && count !== 1);
    })) {
      throw new Error("terminal-state invariant failed: a run is missing, has duplicate terminal transitions, or lacks a durable terminal log");
    }
    const firstHalfRss = mean(result.slice(0, 100).map((run) => run.rssBytes));
    const secondHalfRss = mean(result.slice(100).map((run) => run.rssBytes));
    const childActivityEvents = result.reduce((total, run) => total + run.childActivityEvents, 0);
    const cpuMs = result.reduce((total, run) => total + run.cpuMs, 0);
    const aggregate = {
      supervisorCpuMsPer1000ChildActivityEvents: childActivityEvents === 0 ? null : cpuMs * 1000 / childActivityEvents,
      parentEventLoopDelayP99Ms: delay.percentile(99) / 1e6,
      peakRssBytes: Math.max(...result.map((run) => run.rssBytes)),
      spawnLatencyP99Ms: percentile(result.map((run) => run.spawnMs), 99),
      rssGrowthBytesFirstToLast100: result.length < 200 ? null : secondHalfRss - firstHalfRss,
      parentCpuMsPerRunP99: percentile(result.map((run) => run.cpuMs), 99),
    };
    const violations = result.length < 200
      ? budgetViolations({ ...aggregate, rssGrowthBytesFirstToLast100: 0 })
      : budgetViolations(aggregate);
    process.stdout.write(`${JSON.stringify({ ...summary, aggregate, budgetViolations: violations, runs: result })}\n`);
    if (violations.length > 0) {
      process.stderr.write(`performance budgets exceeded: ${violations.join("; ")}\n`);
      process.exitCode = 1;
    }
  } finally {
    delay.disable();
    await supervisor.close();
    await provider.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function readMemAvailableKb(): Promise<number> {
  const contents = await fs.readFile("/proc/meminfo", "utf8");
  const value = contents.match(/^MemAvailable:\s+(\d+)\s+kB$/m)?.[1];
  if (value === undefined) throw new Error("MemAvailable is missing from /proc/meminfo");
  return Number(value);
}

async function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`deadline waiting for ${label}`)), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(values: readonly number[], percentileValue: number): number {
  const ordered = [...values].sort((left, right) => left - right);
  if (ordered.length === 0) return 0;
  const index = Math.ceil((percentileValue / 100) * ordered.length) - 1;
  return ordered[Math.max(0, index)] ?? 0;
}

async function checkBudgets(file: string): Promise<void> {
  const parsed: unknown = JSON.parse(await fs.readFile(file, "utf8"));
  const aggregate = typeof parsed === "object" && parsed !== null && "aggregate" in parsed ? parsed.aggregate : undefined;
  const measured: Record<string, unknown> = typeof aggregate === "object" && aggregate !== null ? { ...aggregate } : {};
  const violations = budgetViolations(measured);
  if (violations.length > 0) {
    process.stderr.write(`performance budgets exceeded: ${violations.join("; ")}\n`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "--print-budgets" && args.length === 1) {
    process.stdout.write(`${JSON.stringify(performanceBudgets)}\n`);
    return;
  }
  if (args[0] === "--check-budgets" && args.length === 2 && args[1] !== undefined) {
    await checkBudgets(args[1]);
    return;
  }
  const options = parseOptions(args);
  const plan = scenarioPlan(options.seed, options.runs);
  if (options.planOnly) {
    process.stdout.write(`${JSON.stringify(planSummary(options.seed, plan))}\n`);
    return;
  }
  await runChaos(options.seed, plan);
}

function parseLogLine(line: string): unknown {
  const parsed: unknown = JSON.parse(line);
  return parsed;
}

function isLogLine(value: unknown): value is { run?: string; to?: string } {
  return typeof value === "object" && value !== null
    && (!("run" in value) || typeof value.run === "string")
    && (!("to" in value) || typeof value.to === "string");
}

if (process.argv[1]?.endsWith("performance-chaos.ts")) {
  void main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}

