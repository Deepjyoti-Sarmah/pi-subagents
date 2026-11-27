// Entry: wires the modules behind the Supervisor interface.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmod, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { createRunCommand } from "./adapters/command/run-command.ts";
import { readInheritedEnvironment } from "./adapters/environment/inherited-environment.ts";
import { createFrozenTrees } from "./adapters/frozen-trees/frozen-trees.ts";
import { requireAccepted } from "./adapters/frozen-trees/accepted-directory.ts";
import { captureScope, type ScopeGuard } from "./adapters/frozen-trees/scope-guard.ts";
import { createCompareTo } from "./adapters/frozen-trees/compare-directories.ts";
import { resolveDirectory } from "./adapters/frozen-trees/resolve-directory.ts";
import { openJournal } from "./adapters/journal-file/open-journal.ts";
import { buildPiCommand } from "./adapters/pi-process/pi-command.ts";
import { startChild } from "./adapters/pi-process/start-child.ts";
import { probeBwrap } from "./adapters/containment/probe-bwrap.ts";
import { systemClock } from "./adapters/clock/system-clock.ts";
import { createPrivateFiles } from "./adapters/private-files/private-files.ts";
import { identifyProcess } from "./adapters/process-identity/identify-process.ts";
import { startProcess } from "./adapters/process/start-process.ts";
import { admitAssignment, problemWithAgents } from "./features/admission/admit-assignment.ts";
import { createJudge } from "./features/checks/create-judge.ts";
import { startRunDeadlines, type DeadlineLimits } from "./features/deadlines/run-deadlines.ts";
import { driveRun, type DrivenRun } from "./features/runs/drive-run.ts";
import { startWithPrivateFile } from "./features/runs/start-with-private-file.ts";
import type { AcceptedRoot } from "./ports/frozen-trees.ts";
import type { Clock } from "./ports/clock.ts";
import { WaitTimeout, type AgentType, type Assignment, type Check } from "./schema/assignment.ts";
import { CHILD_CONFIG_ENV, type ChildConfig } from "./schema/child-config.ts";
import { RunId } from "./schema/run-id.ts";
import { hardRequestLimit } from "./schema/request-budget.ts";
import type { RunSnapshot } from "./schema/run-snapshot.ts";

export type { AgentType, Assignment, Check, ToolName } from "./schema/assignment.ts";
export type { CheckResult } from "./schema/check-result.ts";
export type { Claim } from "./schema/claim.ts";
export type { RunId } from "./schema/run-id.ts";
export type { RunSnapshot } from "./schema/run-snapshot.ts";

export interface Supervisor {
  /** Resolves once the run is durably accepted, long before it ends. Rejects if the assignment is refused. */
  spawn(assignment: Assignment): Promise<{ id: RunId; reused: boolean }>;
  /** Resolves when all have ended, or at `timeoutMs` with what is known. Rejects when `signal` aborts. */
  wait(ids: readonly RunId[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<RunSnapshot[]>;
  check(id: RunId): RunSnapshot;
  /** Resolves once the runs have ended. */
  cancel(ids: readonly RunId[]): Promise<RunSnapshot[]>;
  list(): RunSnapshot[];
  subscribe(listener: (snapshot: RunSnapshot) => void): () => void;
  /** Cancels what is running. Resolves once no process is left. */
  close(): Promise<void>;
}

export interface SupervisorOptions {
  /** Directory for the journal, frozen copies and private assignment files. Never inside a run's root, nor a root inside it. */
  stateDir: string;
  agents: Readonly<Record<string, AgentType>>;
  /** Command that starts pi. Default: ["pi"]. */
  pi?: readonly string[];
  /** Environment added to the allowlist every child gets. Never journaled. */
  env?: Readonly<Record<string, string>>;
  /** PID namespace containment. Uncontained children require an explicit opt-in. */
  containment?: { bwrapPath?: string; allowUncontained?: boolean };
  /** Defaults are first response 120 s, idle 180 s, tool 15 min and total child time 30 min. */
  deadlines?: Partial<DeadlineLimits>;
  /** Injectable timer scheduler. The default uses Node timers. */
  clock?: Clock;
}

function checkOf(assignment: Assignment): Check {
  if (!assignment.check) throw new Error("no check to run");
  return assignment.check;
}

export async function createSupervisor(options: SupervisorOptions): Promise<Supervisor> {
  const problem = problemWithAgents(options.agents);
  if (problem) throw new Error(problem);
  const journal = await openJournal(options.stateDir);
  await journal.append({ type: "supervisor_opened", format: 1, process: await identifyProcess(process.pid) });
  const stateDir = await realpath(options.stateDir);
  const frozenDir = path.join(stateDir, "frozen");
  await mkdir(frozenDir, { recursive: true, mode: 0o700 });
  const scopeDir = path.join(stateDir, "scope-baselines");
  await mkdir(scopeDir, { recursive: true, mode: 0o700 });
  await chmod(scopeDir, 0o700);

  const inherited = readInheritedEnvironment();
  const bwrap = probeBwrap(options.containment?.bwrapPath);
  const inheritedSecrets = Object.entries(inherited)
    .filter(([name, value]) => /(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API_KEY)/i.test(name) && value.length > 0)
    .map(([, value]) => value);
  const configuredSecrets = Object.keys(options.env ?? {}).flatMap((name) => {
    if (!/(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API_KEY)/i.test(name)) return [];
    const descriptor = Object.getOwnPropertyDescriptor(options.env, name);
    return descriptor && "value" in descriptor && typeof descriptor.value === "string" && descriptor.value.length > 0 ? [descriptor.value] : [];
  });
  const secrets = [...inheritedSecrets, ...configuredSecrets];
  const redact = (text: string): string => secrets.reduce((clean, secret) => clean.replaceAll(secret, "[REDACTED]"), text);
  function readExtraEnvironment(): Record<string, string> {
    const extra = { ...options.env };
    for (const [name, value] of Object.entries(extra)) {
      if (/(?:SECRET|TOKEN|PASSWORD|CREDENTIAL|API_KEY)/i.test(name) && value.length > 0) secrets.push(value);
    }
    return extra;
  }
  const trees = createFrozenTrees(frozenDir, startProcess, inherited);
  const judging = createJudge(trees, createRunCommand(startProcess, inherited, bwrap));
  const privateFiles = createPrivateFiles(path.join(stateDir, "assignments"));
  const compareToState = createCompareTo(stateDir);
  const runs = new Map<RunId, DrivenRun>();
  /** Runs that have not ended, including those not yet accepted. */
  const active = new Set<DrivenRun>();
  const listeners = new Set<(snapshot: RunSnapshot) => void>();
  let closing: Promise<void> | null = null;

  function find(id: RunId): DrivenRun {
    const run = runs.get(id);
    if (!run) throw new Error(`unknown run ${id}`);
    return run;
  }

  function announce(snapshot: RunSnapshot): void {
    for (const listener of listeners) {
      try {
        listener(structuredClone(snapshot));
      } catch (error) {
        process.emitWarning(`a run listener threw: ${String(error)}`);
      }
    }
  }

  function begin(id: RunId, assignment: Assignment, agent: AgentType, accepted: AcceptedRoot, rootDirectoryFd?: number): DrivenRun {
    const { task, root } = assignment;
    const privateFile = privateFiles.prepare(`${id}.json`);
    let scope: ScopeGuard | null = null;
    let protectedChanges: string[] = [];
    const config: ChildConfig = {
      task, root, tools: agent.tools, scope: assignment.scope ?? ["."],
      ...(assignment.limits?.requests === undefined ? {} : { requestBudget: assignment.limits.requests }),
    };
    const limits: DeadlineLimits = {
      firstResponseMs: assignment.limits?.firstResponseMs ?? options.deadlines?.firstResponseMs ?? 120_000,
      idleMs: assignment.limits?.idleMs ?? options.deadlines?.idleMs ?? 180_000,
      toolMs: assignment.limits?.toolMs ?? options.deadlines?.toolMs ?? 15 * 60_000,
      wallMs: assignment.limits?.wallMs ?? options.deadlines?.wallMs ?? 30 * 60_000,
    };
    return driveRun({
      id, assignment, agent, journal, announce,
      id, assignment, agent, journal, announce, redact,
      startChild: async () => {
        scope = await captureScope(root, path.join(scopeDir, `${id}-baseline`));
        return startWithPrivateFile(privateFile, JSON.stringify(config), (written) => {
          const extra = readExtraEnvironment();
          return startChild({
            command: buildPiCommand(options.pi ?? ["pi"], agent),
            directory: root,
            ...(rootDirectoryFd === undefined ? {} : { rootDirectoryFd }),
            env: { ...inherited, ...extra, [CHILD_CONFIG_ENV]: JSON.stringify(written) },
            containment: { path: bwrap.path, available: bwrap.available },
            identify: identifyProcess,
            rootProblem: async () => {
              try {
                await requireAccepted(accepted);
                return null;
              } catch (error) {
                return String(error);
              }
            },
            startProcess,
            ...(assignment.limits?.requests === undefined ? {} : { requestLimit: hardRequestLimit(assignment.limits.requests) }),
          });
        });
      },
      removePrivateFile: async () => {
        await scope?.remove();
        return privateFile.remove();
      },
      judge: async (signal) => {
        protectedChanges = await scope?.restoreProtected(checkOf(assignment)) ?? [];
        return judging.judge({ check: checkOf(assignment), root: accepted, name: id, signal });
      },
      compareTree: async (tree, signal) => {
        if (protectedChanges.length > 0) return `protected files changed: ${protectedChanges.join(", ")}`;
        const changed = await scope?.compare(assignment.scope ?? ["."], checkOf(assignment)) ?? [];
        if (changed.length > 0) return `paths outside scope changed: ${changed.join(", ")}`;
        return judging.compare({ check: checkOf(assignment), root: accepted, tree, signal });
      },
      startDeadlines: (expire, suspended) => startRunDeadlines(options.clock ?? systemClock, limits, expire, suspended),
    });
  }

  async function closeEverything(): Promise<void> {
    for (const run of active) run.requestStop({ state: "cancelled", reason: "the supervisor was closed" });
    await Promise.allSettled([...active].map((run) => run.ended));
    await Promise.allSettled([...runs.values()].map((run) => run.idle()));
    await journal.append({ type: "supervisor_closed" }).catch(() => {}); // a failed journal was reported by its runs
    await journal.close();
  }

  return {
    async spawn(given) {
      const admission = await admitAssignment(given, options.agents, resolveDirectory, compareToState);
      if (closing) throw new Error("the supervisor is closed");
      if (admission.kind === "refused") throw new Error(admission.reason);
      const id = Value.Parse(RunId, randomUUID());
      if (!bwrap.available && !options.containment?.allowUncontained) {
        await journal.append({ type: "containment_refused", run: id, reason: bwrap.reason });
        throw new Error(bwrap.reason);
      }
      if (!bwrap.available) {
        await journal.append({ type: "uncontained_allowed", run: id, reason: bwrap.reason });
      }
      let rootDirectoryFd: number | undefined;
      if (bwrap.available) {
        try {
          rootDirectoryFd = fs.openSync(admission.root.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
        } catch (error) {
          throw new Error(`the accepted root could not be opened: ${String(error)}`);
        }
      }
      const run = begin(id, admission.assignment, admission.agent, admission.root, rootDirectoryFd);
      active.add(run);
      const forget = () => {
        active.delete(run);
        if (rootDirectoryFd !== undefined) fs.closeSync(rootDirectoryFd);
      };
      run.ended.then(forget, forget);
      await run.accepted;
      runs.set(id, run);
      return { id, reused: false };
    },
    async wait(ids, { signal, timeoutMs } = {}) {
      if (timeoutMs !== undefined && !Value.Check(WaitTimeout, timeoutMs)) throw new Error(`timeoutMs ${timeoutMs} is not a delay a timer holds`);
      const waited = ids.map(find);
      signal?.throwIfAborted();
      const gaveUp = Promise.withResolvers<void>();
      const onAbort = () => gaveUp.resolve();
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = timeoutMs === undefined ? undefined : setTimeout(gaveUp.resolve, timeoutMs);
      try {
        await Promise.race([Promise.all(waited.map((run) => run.ended)), gaveUp.promise]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      signal?.throwIfAborted();
      return waited.map((run) => run.snapshot());
    },
    check: (id) => find(id).snapshot(),
    async cancel(ids) {
      const cancelled = ids.map(find);
      if (!closing) for (const run of cancelled) run.requestStop({ state: "cancelled", reason: "cancelled by the caller" });
      await Promise.all(cancelled.map((run) => run.ended));
      return cancelled.map((run) => run.snapshot());
    },
    list: () => [...runs.values()].map((run) => run.snapshot()),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    close: () => (closing ??= closeEverything()),
  };
}
