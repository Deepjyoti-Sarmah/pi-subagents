import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { unlessAborted } from "./abort.ts";
import { validateAgents, validateAssignment } from "./assignment.ts";
import { createJudge } from "./check-runner.ts";
import { ChildDied, startChild, type ChildConnection, type Settled } from "./child-connection.ts";
import { CONFIG_ENV, type ChildConfig } from "./child-extension.ts";
import { treeId } from "./frozen-copy.ts";
import { JournalFailed, openJournal } from "./journal.ts";
import { processIdentity } from "./process-identity.ts";
import type {
  AgentType, Assignment, RunId, RunSnapshot, Supervisor, SupervisorOptions, TerminalState,
} from "./types.ts";
export type * from "./types.ts";

interface Verdict {
  state: TerminalState;
  reason?: string;
}

interface Run {
  readonly id: RunId;
  readonly assignment: Assignment;
  readonly agent: AgentType;
  /** Aborted with a Verdict to end the run early. */
  readonly stop: AbortController;
  /** Replaced, never mutated, and only once the facts in it are durable. */
  snapshot: RunSnapshot;
  /** Resolves once the terminal record is durable and announced; rejects if it cannot be made durable. */
  ended: Promise<void>;
}

const INHERITED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR"];

const DEFAULT_WALL_MS = 30 * 60_000;

const INSTRUCTIONS = `You are a subagent with one assignment. While work remains, every turn must include a tool call. Never end on a plan, a promise or a question. When the work is complete, call finish with status=done. Only if truly blocked (contradictory requirements, missing access), call finish with status=blocked, what you tried and the exact blocker. Do not report done for work you have not verified.`;

export async function createSupervisor(options: SupervisorOptions): Promise<Supervisor> {
  validateAgents(options.agents);
  const journal = await openJournal(options.stateDir);
  await journal.append("supervisor_opened", { format: 1, process: await processIdentity(process.pid) });
  const stateDir = await realpath(options.stateDir);
  const frozenDir = path.join(stateDir, "frozen");
  await mkdir(frozenDir, { recursive: true, mode: 0o700 });
  const judge = createJudge();
  const runs = new Map<RunId, Run>();
  /** Every run that may still own a process, including ones not yet accepted. */
  const active = new Set<Run>();
  const listeners = new Set<(snapshot: RunSnapshot) => void>();
  let closing: Promise<void> | null = null;

  function find(id: RunId): Run {
    const run = runs.get(id);
    if (!run) throw new Error(`unknown run ${id}`);
    return run;
  }

  /** The only way a run's snapshot changes: the fact is durable first, then visible, then announced. */
  async function record(
    run: Run,
    type: string,
    facts: Readonly<Record<string, unknown>>,
    change: Partial<RunSnapshot>,
  ): Promise<void> {
    await journal.append(type, { run: run.id, ...facts });
    run.snapshot = { ...run.snapshot, ...change };
    for (const listener of listeners) {
      try { listener(view(run)); } catch (error) { process.emitWarning(error as Error); }
    }
  }

  /** Does the run's work and concludes. Leaves no process behind, and writes no ending. */
  async function work(run: Run): Promise<Verdict> {
    const { assignment, stop: { signal } } = run;
    signal.throwIfAborted();
    let child: ChildConnection;
    try {
      child = await startChild({
        command: childCommand(options.pi ?? ["pi"], run.agent),
        cwd: assignment.root,
        env: { ...inheritedEnv(), ...options.env, [CONFIG_ENV]: JSON.stringify(childConfig(run)) },
      });
    } catch (error) {
      return { state: "failed", reason: `the child could not start: ${String(error)}` };
    }
    const wallMs = assignment.limits?.wallMs ?? DEFAULT_WALL_MS;
    const wall = setTimeout(() => stop(run, "timed_out", `the run exceeded its wall limit of ${wallMs} ms`), wallMs);
    try {
      await record(run, "child_started", { process: await processIdentity(child.pid) }, { state: "running" });
      const settled = await unlessAborted(child.prompt(assignment.task), signal);
      clearTimeout(wall); // the limit is the child's; a check has its own
      const { claim } = settled;
      if (!claim) return { state: "failed", reason: whyNoClaim(settled) };
      await record(run, "claimed", { claim }, { state: "judging", claim });
      if (claim.status === "blocked") return { state: "blocked", reason: claim.summary };
      if (!assignment.check) return { state: "unverified", reason: "no check was given" };
      const check = await judge({
        check: assignment.check,
        root: assignment.root,
        copy: path.join(frozenDir, run.id),
        env: inheritedEnv(),
        signal,
      });
      signal.throwIfAborted(); // a check we stopped proves nothing
      await record(run, "checked", { check }, { check });
      if (check.outcome === "unavailable") return { state: "unverified", reason: check.reason ?? "the check could not complete" };
      if (check.outcome === "failed") return { state: "failed", reason: "the check failed" };
      await child.stop(); // from here the child cannot change what was judged
      if ((await treeId(assignment.root).catch(() => null)) !== check.tree) {
        return { state: "unverified", reason: "the root changed while it was being judged" };
      }
      return { state: "done" };
    } finally {
      clearTimeout(wall);
      await child.stop();
    }
  }

  /** One ending per run, by construction: this runs once, and ends in the only run_ended record. */
  async function execute(run: Run): Promise<void> {
    const verdict = await work(run).catch((error: unknown): Verdict => {
      if (error instanceof JournalFailed) throw error; // nothing can be made durable, so nothing is announced
      if (run.stop.signal.aborted) return run.stop.signal.reason as Verdict;
      if (error instanceof ChildDied) return { state: "crashed", reason: error.message };
      return { state: "failed", reason: String(error) };
    });
    await record(run, "run_ended", { ...verdict }, verdict);
  }

  /** Asks a run to end early. The first request wins; an ended run is unaffected. */
  function stop(run: Run, state: TerminalState, reason: string): void {
    run.stop.abort({ state, reason } satisfies Verdict);
  }

  const view = (run: Run): RunSnapshot => structuredClone(run.snapshot);

  return {
    async spawn(given) {
      const agent = Object.hasOwn(options.agents, given.agent) ? options.agents[given.agent] : undefined;
      if (!agent) throw new Error(`unknown agent type ${given.agent}`);
      const assignment = await validateAssignment(given, stateDir);
      const id = randomUUID();
      const run: Run = {
        id, assignment, agent,
        stop: new AbortController(),
        snapshot: { id, agent: assignment.agent, task: assignment.task, root: assignment.root, state: "starting" },
        ended: Promise.resolve(),
      };
      if (closing) throw new Error("the supervisor is closed");
      const accepted = journal.append("run_accepted", { run: id, assignment, agent });
      run.ended = accepted.then(() => execute(run)).finally(() => active.delete(run));
      run.ended.catch(() => {}); // reported to whoever waits
      active.add(run);
      await accepted;
      runs.set(id, run);
      return { id, reused: false };
    },
    async wait(ids, { signal, timeoutMs } = {}) {
      const waited = ids.map(find);
      const all = Promise.all(waited.map((run) => run.ended));
      const abandoned = new AbortController();
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => abandoned.abort(), timeoutMs);
      const onAbort = () => abandoned.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      try {
        await unlessAborted(all, abandoned.signal);
      } catch (error) {
        if (!abandoned.signal.aborted) throw error; // the run could not be made durable
        signal?.throwIfAborted();
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      return waited.map(view);
    },
    check: (id) => view(find(id)),
    async cancel(ids) {
      const cancelled = ids.map(find);
      for (const run of cancelled) stop(run, "cancelled", "cancelled by the caller");
      await Promise.all(cancelled.map((run) => run.ended));
      return cancelled.map(view);
    },
    list: () => [...runs.values()].map(view),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close() {
      closing ??= (async () => {
        for (const run of active) stop(run, "cancelled", "the supervisor was closed");
        await Promise.allSettled([...active].map((run) => run.ended));
        await journal.append("supervisor_closed", {});
        await journal.close();
      })();
      return closing;
    },
  };
}

function whyNoClaim({ stopReason, errorMessage }: Settled): string {
  if (stopReason === "error") return `the model request failed: ${errorMessage ?? "no reason given"}`;
  if (stopReason !== "stop") return `the child's last turn ended with ${stopReason ?? "no answer"}`;
  return "the child ended without calling finish";
}

function childConfig({ agent, assignment }: Run): ChildConfig {
  return { root: assignment.root, tools: agent.tools, scope: assignment.scope ?? ["."] };
}

function childCommand(pi: readonly string[], agent: AgentType): string[] {
  return [
    ...pi,
    "--mode", "rpc", "--no-session",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-approve", "--no-mcp",
    "--model", agent.model,
    "--tools", [...agent.tools, "finish"].join(","),
    "--extension", path.join(import.meta.dirname, "child-extension.ts"),
    "--append-system-prompt", INSTRUCTIONS,
  ];
}

function inheritedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
