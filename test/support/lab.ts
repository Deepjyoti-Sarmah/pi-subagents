// One isolated world per test: temp root, temp state, own PI_CODING_AGENT_DIR, real pi, fake provider.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { createSupervisor } from "../../src/supervisor.ts";
import type { AgentType, Assignment, Check, Supervisor, SupervisorOptions } from "../../src/supervisor.ts";
import { startFakeProvider, type FakeProvider, type ProviderRequest, type Reply } from "./fake-provider.ts";

const PI_PACKAGE = path.join(
  os.homedir(),
  ".pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent",
);
const PI_CLI = path.join(PI_PACKAGE, "dist/bundle/cli.js");
/** Starts the real pi. */
export const PI_COMMAND = [process.execPath, PI_CLI];

export interface Lab {
  /** Temp directory holding everything below. */
  dir: string;
  /** The root a child is assigned. Starts with a.txt = "old". */
  root: string;
  stateDir: string;
  provider: FakeProvider;
  supervisor: Supervisor;
  assignment(extra?: Partial<Assignment>): Assignment;
  /** Pids of live processes that belong to this lab, however they were parented. */
  processes(): { pid: number; command: string }[];
}

const AGENTS: Record<string, AgentType> = {
  writer: { model: "fake/fake", tools: ["read", "write", "edit", "ls"] },
};

export async function createLab(
  t: TestContext,
  script: (request: ProviderRequest) => Reply | Promise<Reply>,
  { piWith, wantedEnv, ...overrides }: Partial<SupervisorOptions> & {
    /** A pi command that needs to know the state directory. */
    piWith?: (stateDir: string) => string[];
    /** Added to the child's environment. */
    wantedEnv?: Record<string, string>;
  } = {},
): Promise<Lab> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-test-")));
  const made = (name: string) => {
    const p = path.join(dir, name);
    fs.mkdirSync(p);
    return p;
  };
  const [root, agentDir, home, tmp] = [made("root"), made("agent"), made("home"), made("tmp")];
  const stateDir = path.join(dir, "state");
  fs.writeFileSync(path.join(root, "a.txt"), "old");
  const provider = await startFakeProvider(script);
  fs.writeFileSync(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        fake: { baseUrl: provider.baseUrl, apiKey: "x", api: "openai-completions", models: [{ id: "fake" }] },
      },
    }),
  );
  let supervisor: Supervisor | null = null;
  const processes = () => processesMentioning(dir);
  t.after(async () => {
    let left: ReturnType<typeof processes> = [];
    try {
      if (supervisor) await within(supervisor.close(), "close", 15_000);
    } finally {
      left = processes();
      for (const { pid } of left) process.kill(pid, "SIGKILL"); // ours: matched by this lab's unique directory
      await provider.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.deepEqual(left, [], "processes left behind");
  });
  supervisor = await createSupervisor({
    stateDir,
    agents: AGENTS,
    pi: piWith ? piWith(stateDir) : PI_COMMAND,
    env: { HOME: home, TMPDIR: tmp, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0", ...wantedEnv },
    // A fixed, plentiful memory reading: the real /proc/meminfo would queue runs under load, and a fake clock never retries them.
    memory: { read: () => ({ availableBytes: 16 * 2 ** 30, totalBytes: 16 * 2 ** 30 }) },
    ...overrides,
  });
  return {
    dir, root, stateDir, provider, supervisor, processes,
    assignment: (extra = {}) => ({ agent: "writer", task: "change a.txt", root, ...extra }),
  };
}

/** Linux: scan /proc for live processes whose cwd, command line or environment names `dir`. */
function processesMentioning(dir: string): { pid: number; command: string }[] {
  const found: { pid: number; command: string }[] = [];
  for (const name of fs.readdirSync("/proc")) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    const read = (f: () => string): string => { try { return f(); } catch { return ""; } };
    const command = read(() => fs.readFileSync(`/proc/${pid}/cmdline`, "utf8"));
    const cwd = read(() => fs.readlinkSync(`/proc/${pid}/cwd`));
    const env = read(() => fs.readFileSync(`/proc/${pid}/environ`, "utf8"));
    if ([command, cwd, env].some((s) => s.includes(dir))) found.push({ pid, command: command.replaceAll("\0", " ") });
  }
  return found;
}

/** Rejects if `promise` has not settled within `ms`. */
export async function within<T>(promise: Promise<T>, what: string, ms = 60_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`deadline: ${what} took over ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits until `probe` returns a value, with a deadline. */
export async function until<T>(probe: () => T | undefined | false, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`deadline: ${what} took over ${ms}ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function gate(): { open: () => void; opened: Promise<void> } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** A check that runs `script` with sh. */
export const sh = (script: string, timeoutMs?: number): Check => ({
  command: ["sh", "-c", script],
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
});

export const read = (...parts: string[]): string => fs.readFileSync(path.join(...parts), "utf8");

/** The scripted child: write `content` to a.txt, then finish. */
export const writeThenFinish =
  (content = "good", summary = "wrote a.txt") =>
  ({ n }: ProviderRequest): Reply =>
    n === 0
      ? { calls: [["write", { path: "a.txt", content }]] }
      : { calls: [["finish", { status: "done", summary, evidence: "none" }]] };
