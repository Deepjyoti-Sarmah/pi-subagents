// Entry: wires the modules behind the Supervisor interface.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { access, chmod, constants, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createRunCommand } from "./adapters/command/run-command.ts";
import { readInheritedEnvironment } from "./adapters/environment/inherited-environment.ts";
import { createFrozenTrees } from "./adapters/frozen-trees/frozen-trees.ts";
import { openStateLock } from "./adapters/state-lock/state-lock.ts";
import { requireAccepted } from "./adapters/frozen-trees/accepted-directory.ts";
import { captureScope, type ScopeGuard } from "./adapters/frozen-trees/scope-guard.ts";
import { createCompareTo } from "./adapters/frozen-trees/compare-directories.ts";
import { resolveDirectory } from "./adapters/frozen-trees/resolve-directory.ts";
import { openJournal } from "./adapters/journal-file/open-journal.ts";
import { openJsonlLog } from "./adapters/observability/jsonl-log.ts";
import { buildPiCommand } from "./adapters/pi-process/pi-command.ts";
import { startChild } from "./adapters/pi-process/start-child.ts";
import { probeBwrap } from "./adapters/containment/probe-bwrap.ts";
import { prepareCheckSandbox, type CheckSandboxOptions } from "./adapters/command/check-sandbox.ts";
import { systemClock } from "./adapters/clock/system-clock.ts";
import { createPrivateFiles } from "./adapters/private-files/private-files.ts";
import { removeDeadAssignments } from "./adapters/private-files/remove-dead-assignments.ts";
import { identifyProcess } from "./adapters/process-identity/identify-process.ts";
import { reapProcess } from "./adapters/process-identity/reap-process.ts";
import { startProcess } from "./adapters/process/start-process.ts";
import { createGhosttyPanes } from "./adapters/ghostty-panes/ghostty-panes.ts";
import { createHerdrPanes } from "./adapters/herdr-panes/herdr-panes.ts";
import { createTmuxPanes } from "./adapters/tmux-panes/tmux-panes.ts";
import { createZellijPanes } from "./adapters/zellij-panes/zellij-panes.ts";
import { admitAssignment, problemWithAgents } from "./features/admission/admit-assignment.ts";
import { createJudge, DEFAULT_TIMEOUT_MS } from "./features/checks/create-judge.ts";
import { startRunDeadlines, type DeadlineLimits } from "./features/deadlines/run-deadlines.ts";
import { driveRun, type DrivenRun } from "./features/runs/drive-run.ts";
import { startWithPrivateFile } from "./features/runs/start-with-private-file.ts";
import { createRunQueue } from "./features/runs/run-queue.ts";
import { procMeminfo } from "./adapters/memory/proc-meminfo.ts";
import type { Memory } from "./ports/memory.ts";
import { createViewerPanes, detectPaneBackend, type PaneBackendName, type ViewerPanes } from "./features/panes/viewer-panes.ts";
import type { AcceptedRoot } from "./ports/frozen-trees.ts";
import type { Clock } from "./ports/clock.ts";
import type { Journal } from "./ports/journal.ts";
import type { RunLogger } from "./ports/observability.ts";
import { AgentType as AgentTypeSchema, Assignment as AssignmentSchema, WaitTimeout, type AgentType, type Assignment, type Check } from "./schema/assignment.ts";
import { CHILD_CONFIG_ENV, type ChildConfig } from "./schema/child-config.ts";
import { RunId } from "./schema/run-id.ts";
import { readAncestry } from "./adapters/process-ancestry/read-ancestry.ts";
import { terminalState } from "./features/viewer/run-view.ts";
import type { RunSnapshot } from "./schema/run-snapshot.ts";
import { Usage as UsageSchema } from "./schema/usage.ts";
import { createWriterIntegrator, type WriterIntegrationCheck } from "./adapters/multi-agent/writer-integrator.ts";
import { createWriterWorkspace, listAbandonedWriterCopies, markWriterWorkspaceAbandoned, markWriterWorkspaceIntegrated, type WriterWorkspace } from "./adapters/multi-agent/writer-workspace.ts";
import { createWriterScheduler, type WriterRequest, type WriterScheduler } from "./features/multi-agent/writer-scheduler.ts";
import { Claim as ClaimSchema } from "./schema/claim.ts";
import { CheckResult as CheckResultSchema } from "./schema/check-result.ts";
import { Ending as EndingSchema, PrivateFileRemovalFailure, type PrivateFileRemovalFailure as PrivateFileRemovalFailureType } from "./schema/run-facts.ts";

export type { AgentType, Assignment, Check, ToolName } from "./schema/assignment.ts";
export type { CheckResult } from "./schema/check-result.ts";
export type { Claim } from "./schema/claim.ts";
export type { RunId } from "./schema/run-id.ts";
export type { RunSnapshot } from "./schema/run-snapshot.ts";
export { createWriterScheduler } from "./features/multi-agent/writer-scheduler.ts";
export type { WriterRequest, WriterScheduler, WriterSchedulerOptions } from "./features/multi-agent/writer-scheduler.ts";
export { createWriterWorkspace, listAbandonedWriterCopies, markWriterWorkspaceAbandoned, markWriterWorkspaceIntegrated } from "./adapters/multi-agent/writer-workspace.ts";
export type { WriterWorkspace } from "./adapters/multi-agent/writer-workspace.ts";
export { createWriterIntegrator } from "./adapters/multi-agent/writer-integrator.ts";
export type { WriterIntegrationCheck, WriterIntegrationResult, WriterIntegrator, WriterIntegratorOptions } from "./adapters/multi-agent/writer-integrator.ts";

export interface MultiAgentCoordinatorOptions {
  repository: string;
  storage: string;
  resultBranch: string;
  check: WriterIntegrationCheck;
  capacity: number;
  maxDiskBytes: number;
}

export interface MultiAgentCoordinator {
  /** Work runs in an isolated commit-based copy; successful work is integrated and checked before this resolves. */
  submit<T>(request: WriterRequest, work: (workspace: WriterWorkspace, signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Lists retained copies not currently owned by this coordinator. It never removes a copy. */
  listAbandoned(): Promise<string[]>;
  close(): Promise<void>;
}

function makeMultiAgentCoordinator(options: MultiAgentCoordinatorOptions, journal: Journal): MultiAgentCoordinator {
  const scheduler: WriterScheduler = createWriterScheduler({ capacity: options.capacity, maxDiskBytes: options.maxDiskBytes });
  const integrator = createWriterIntegrator({
    repository: options.repository,
    storage: options.storage,
    resultBranch: options.resultBranch,
    check: options.check,
  });
  const activeCopies = new Set<string>();
  return {
    submit<T>(request: WriterRequest, work: (workspace: WriterWorkspace, signal: AbortSignal) => Promise<T>) {
      const writer = randomUUID();
      const resources = [...new Set(request.resources ?? [])];
      const queued = journal.append({ type: "writer_queued", writer, diskBytes: request.diskBytes, resources });
      let finalized = false;
      return (queued ?? Promise.resolve()).then(() => scheduler.submit(request, async (signal) => {
        let workspace: WriterWorkspace | undefined;
        let integrated = false;
        let state: "done" | "failed" | "cancelled" = "failed";
        try {
          await journal.append({ type: "writer_lease_acquired", writer, resources });
          const created = await createWriterWorkspace(options.repository, options.storage, options.maxDiskBytes, async (planned) => {
            await journal.append({ type: "writer_copy_planned", writer, repository: planned.repository, directory: planned.directory, base: planned.base });
          });
          workspace = created;
          await journal.append({ type: "writer_copy_created", writer, repository: created.repository, directory: created.directory, base: created.base });
          activeCopies.add(created.directory);
          const result = await work(created, signal);
          const integration = await integrator.integrate([created], () => journal.append({
            type: "writer_integration_started", writer, branch: options.resultBranch, directories: [created.directory],
          }));
          await journal.append({ type: "writer_integration_checked", writer, branch: integration.branch, commit: integration.commit });
          await markWriterWorkspaceIntegrated(created);
          integrated = true;
          state = "done";
          return result;
        } catch (error) {
          if (signal.aborted) state = "cancelled";
          throw error;
        } finally {
          if (workspace !== undefined) {
            activeCopies.delete(workspace.directory);
            if (!integrated) await markWriterWorkspaceAbandoned(workspace).catch(() => {});
          }
          await journal.append({ type: "writer_lease_released", writer });
          await journal.append({ type: "writer_ended", writer, state });
          finalized = true;
        }
      })).catch(async (error: unknown) => {
        if (!finalized) {
          await journal.append({ type: "writer_lease_released", writer });
          await journal.append({ type: "writer_ended", writer, state: request.signal?.aborted ? "cancelled" : "failed" });
        }
        throw error;
      });
    },
    listAbandoned: () => listAbandonedWriterCopies(options.storage, [...activeCopies]),
    close: () => scheduler.close(),
  };
}

export interface Supervisor {
  /** Resolves once the run is durably accepted, long before it ends. Rejects if the assignment is refused. */
  /** `pane: false` keeps this run headless even when viewer panes are on. */
  spawn(assignment: Assignment, options?: { force?: boolean; pane?: boolean }): Promise<{ id: RunId; reused: boolean }>;
  /**
   * Starts a new run from a prior interrupted run's saved assignment and tree, without weakening its agent. A root that
   * matches no saved tree is refused unless `acceptChangedTree` is true; then the journal records the trees it replaced.
   */
  resume(id: RunId, options?: { acceptChangedTree?: boolean }): Promise<{ id: RunId; reused: false }>;
  /** Resolves when all have ended, or at `timeoutMs` with what is known. Rejects when `signal` aborts. */
  wait(ids: readonly RunId[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<RunSnapshot[]>;
  check(id: RunId): RunSnapshot;
  /** Resolves once the runs have ended. */
  cancel(ids: readonly RunId[]): Promise<RunSnapshot[]>;
  list(): RunSnapshot[];
  /** Current run, orphan, writer-copy and containment state for diagnosis. */
  doctor(): SupervisorDoctor;
  subscribe(listener: (snapshot: RunSnapshot) => void): () => void;
  /** Creates a coordinator whose writer lifecycle is durable in this supervisor's journal. */
  multiAgent(options: MultiAgentCoordinatorOptions): MultiAgentCoordinator;
  /** Cancels what is running. Resolves once no process is left. */
  close(): Promise<void>;
}

export interface SupervisorDoctor {
  runs: RunSnapshot[];
  orphans: { id: RunId; reason: string }[];
  worktrees: { directory: string; state: "active" | "abandoned" | "integrated" }[];
  containment: { available: boolean; reason?: string };
  logging: { available: boolean; gap: boolean };
  /** `backend` is null when no viewer can be shown. `headless` counts live runs left without a viewer by the cap. */
  panes: { backend: string | null; open: number; headless: number };
}

/** Read-only viewer panes, one per run, in the terminal the parent runs in (ticket 15). Off by default. */
export interface PaneOptions {
  enabled?: boolean;
  /** "auto" picks the innermost of herdr, tmux, zellij and ghostty. All four are built. Default "auto". */
  backend?: "auto" | PaneBackendName;
  /** Most viewers open at once; later runs stay headless. Default 4. */
  max?: number;
  /** The command a viewer pane runs. Default: node src/viewer.ts --events <eventLog> --run <id>, plus --wait-key in Ghostty. */
  viewer?: (run: { id: RunId; eventLog: string }) => readonly string[];
  /** Where the terminal is detected from. Default process.env. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Process names of this process's ancestors, nearest first; the nearest backend among them wins. Default: read from /proc. */
  ancestry?: readonly string[];
  /** Event logs of other sessions: the startup sweep also removes kept viewers of runs that ended in them. */
  otherEventLogs?: readonly string[];
}

export interface SupervisorOptions {
  /** Directory for the journal, frozen copies and private assignment files. Never inside a run's root, nor a root inside it. */
  stateDir: string;
  agents: Readonly<Record<string, AgentType>>;
  /** Command that starts pi. Default: ["pi"]. */
  pi?: readonly string[];
  /** Environment added to the allowlist every child gets. Never journaled. */
  env?: Readonly<Record<string, string>>;
  /**
   * PID namespace containment. Uncontained children require an explicit opt-in.
   * `writablePaths`: absolute folders a contained child may write besides its agent folder. Default none; the live trial
   * names its shared auth folder here so children can lock the one auth.json every run links to.
   * `checks`: a contained check runs with no network and an empty home (tool folders on PATH stay readable), under
   * memory and task caps in a systemd user scope (default 2 GiB, 512 tasks). Without a scope it runs uncapped, with one note.
   */
  containment?: { bwrapPath?: string; allowUncontained?: boolean; writablePaths?: readonly string[]; checks?: CheckSandboxOptions };
  /** Defaults are first response 120 s, idle 180 s, tool 15 min and total child time 30 min. */
  deadlines?: Partial<DeadlineLimits>;
  /** Injectable timer scheduler. The default uses Node timers. */
  clock?: Clock;
  panes?: PaneOptions;
  limits?: LiveRunLimits;
  /** The memory reading for the live-run limit. Default: /proc/meminfo. */
  memory?: Memory;
}

/** How many children may be live at once (ticket 17). Spawns past the limit wait in a queue and start in order. */
export interface LiveRunLimits {
  /** Most runs live at once. Default: one per 1.5 GiB of total memory, at least 1 and at most 8. */
  maxLive?: number;
  /** A run starts only while available memory is above this fraction of the total. Default 0.15. */
  memoryFloor?: number;
  /** A run that waits in the queue this long is cancelled. Default: it waits as long as it takes. */
  queueTimeoutMs?: number;
}

const DEFAULT_PANE_MAX = 4;
const DEFAULT_MEMORY_FLOOR = 0.15;
const MEMORY_RETRY_MS = 1000;
const GIB = 1024 ** 3;

/** One live run per 1.5 GiB of total memory, at least 1 and at most 8 (measured in ticket 17). */
function defaultMaxLive(memory: Memory): number {
  const reading = memory.read();
  if (reading === undefined) return 1;
  return Math.min(8, Math.max(1, Math.floor(reading.totalBytes / (1.5 * GIB))));
}

const LoggedTransition = Type.Object({ kind: Type.Literal("transition"), to: Type.String(), run: RunId });

/** One event-log line, or null when it does not parse. */
function parsedLine(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line);
    return value;
  } catch {
    return null;
  }
}

/** Runs with an ending in the given event logs. A log that cannot be read, or a line that does not parse, adds nothing. */
function endedIn(eventLogs: readonly string[]): RunId[] {
  const ended: RunId[] = [];
  for (const eventLog of eventLogs) {
    let text: string;
    try { text = fs.readFileSync(eventLog, "utf8"); } catch { continue; }
    for (const line of text.split("\n")) {
      const record = parsedLine(line);
      if (Value.Check(LoggedTransition, record) && terminalState(record.to) !== null) ended.push(record.run);
    }
  }
  return ended;
}

/** Chooses the backend. A backend that is named or detected but cannot be used leaves runs headless, with one note. */
async function openViewerPanes(given: PaneOptions | undefined, journal: Journal): Promise<ViewerPanes> {
  const noteFor = (backend: string) => async (run: RunId | undefined, reason: string) => {
    await journal.append({ type: "pane_note", backend, reason, ...(run === undefined ? {} : { run }) }).catch(() => {});
  };
  if (given?.enabled !== true) return createViewerPanes(null, 0, noteFor("none"));
  const environment = given.environment ?? process.env;
  const max = given.max ?? DEFAULT_PANE_MAX;
  const name = given.backend === undefined || given.backend === "auto" ? detectPaneBackend(environment, given.ancestry ?? readAncestry()) : given.backend;
  if (name === null) return createViewerPanes(null, max, noteFor("none"));
  const note = noteFor(name);
  const PATH = environment.PATH ?? process.env.PATH ?? "/usr/bin:/bin";
  const HOME = environment.HOME ?? process.env.HOME ?? "/";
  if (name === "herdr") {
    const socket = environment.HC_TERMINAL_SOCKET ?? "";
    if (socket === "") {
      await note(undefined, "herdr was asked for but $HC_TERMINAL_SOCKET names no herdr core; runs stay headless");
      return createViewerPanes(null, max, note);
    }
    // Only the core's socket and the parent terminal: viewers are parented under it, and no call reaches another core.
    const parent = environment.HC_TERMINAL_ID;
    return createViewerPanes(createHerdrPanes({ PATH, HOME, HC_SOCKET: socket, ...(parent ? { HC_TERMINAL_ID: parent } : {}) }), max, note);
  }
  if (name === "ghostty") {
    // A window needs the display and the XDG dirs Ghostty reads its config from; nothing else is passed on.
    const shown = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_DIRS", "DBUS_SESSION_BUS_ADDRESS", "LANG"]
      .flatMap((key) => environment[key] ? [[key, environment[key]] as const] : []);
    if (!environment.DISPLAY && !environment.WAYLAND_DISPLAY) {
      await note(undefined, "ghostty was asked for but neither $DISPLAY nor $WAYLAND_DISPLAY is set; runs stay headless");
      return createViewerPanes(null, max, note);
    }
    return createViewerPanes(createGhosttyPanes({ PATH, HOME, ...Object.fromEntries(shown) }), max, note);
  }
  if (name === "zellij") {
    const session = environment.ZELLIJ_SESSION_NAME ?? "";
    if (session === "") {
      await note(undefined, "zellij was asked for but $ZELLIJ_SESSION_NAME names no zellij session; runs stay headless");
      return createViewerPanes(null, max, note);
    }
    // Only what finds the session's socket: the session is named on every call, and no call reaches another server.
    const shown = ["ZELLIJ_SOCKET_DIR", "XDG_RUNTIME_DIR", "TMPDIR"].flatMap((key) => environment[key] ? [[key, environment[key]] as const] : []);
    return createViewerPanes(createZellijPanes(session, { PATH, HOME, ...Object.fromEntries(shown) }), max, note);
  }
  const [socket = "", , session = ""] = (environment.TMUX ?? "").split(",");
  if (socket === "" || session === "") {
    await note(undefined, "tmux was asked for but $TMUX names no tmux session; runs stay headless");
    return createViewerPanes(null, max, note);
  }
  return createViewerPanes(createTmuxPanes(socket, session, { PATH, HOME }), max, note);
}

function checkOf(assignment: Assignment): Check {
  if (!assignment.check) throw new Error("no check to run");
  return assignment.check;
}

/** Every field that can change what a run does or how it is judged; the root is normalised so one tree has one key. */
function liveKey(assignment: Assignment): string {
  return JSON.stringify([
    assignment.agent, assignment.task, path.resolve(assignment.root), assignment.scope ?? ["."],
    sortedEntries(assignment.check), sortedEntries(assignment.limits),
  ]);
}

function sortedEntries(value: Readonly<Record<string, unknown>> | undefined): [string, unknown][] | null {
  return value === undefined ? null : Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b));
}

function resultKey(assignment: Assignment, agent: AgentType): string {
  return JSON.stringify([liveKey(assignment), agent.model, [...agent.tools].sort()]);
}

interface SavedRun {
  assignment: Assignment;
  agent: AgentType;
  /** Every tree the run is known to have left in its root: the accepted tree, then each checked tree, oldest first. */
  trees: string[];
  /** The run that already resumed this one, if any. */
  resumedBy?: RunId;
}

const QUEUED_AT_RESTART = "the supervisor restarted while this run was queued; spawn it again";

async function restoreRuns(
  journal: Journal,
  cleanupFailures: ReadonlyMap<RunId, PrivateFileRemovalFailureType>,
): Promise<Map<RunId, RunSnapshot>> {
  const restored = new Map<RunId, RunSnapshot>();
  const unfinished = new Set<RunId>();
  /** Queued and never started (ticket 17): these end failed rather than wait again. */
  const waiting = new Set<RunId>();
  const children = new Map<RunId, import("./schema/run-facts.ts").ProcessIdentity>();
  for (const record of journal.records) {
    if (record.type === "run_accepted" && Value.Check(RunId, record.run)
      && typeof record.assignment === "object" && record.assignment !== null
      && "agent" in record.assignment && typeof record.assignment.agent === "string"
      && "task" in record.assignment && typeof record.assignment.task === "string"
      && "root" in record.assignment && typeof record.assignment.root === "string") {
      const id = Value.Parse(RunId, record.run);
      restored.set(id, {
        id, ...(Value.Check(RunId, record.resumes) ? { resumes: Value.Parse(RunId, record.resumes) } : {}),
        agent: record.assignment.agent, task: record.assignment.task, root: record.assignment.root,
        state: "interrupted", reason: "supervisor stopped before recording an ending",
        liveness: { activityCount: 0, progressCount: 0 },
      });
      unfinished.add(id);
      continue;
    }
    if (!Value.Check(RunId, record.run)) continue;
    const id = Value.Parse(RunId, record.run);
    const snapshot = restored.get(id);
    if (!snapshot) continue;
    if (record.type === "child_started" && typeof record.process === "object" && record.process !== null
      && "pid" in record.process && typeof record.process.pid === "number"
      && "startTicks" in record.process && (typeof record.process.startTicks === "string" || record.process.startTicks === null)
      && "bootId" in record.process && (typeof record.process.bootId === "string" || record.process.bootId === null)) {
      children.set(id, {
        pid: record.process.pid,
        startTicks: record.process.startTicks,
        bootId: record.process.bootId,
      });
    } else if (record.type === "run_queued") {
      waiting.add(id);
    } else if (record.type === "run_dequeued") {
      waiting.delete(id);
    } else if (record.type === "claimed" && Value.Check(ClaimSchema, record.claim)) {
      snapshot.claim = Value.Parse(ClaimSchema, record.claim);
    } else if (record.type === "checked" && Value.Check(CheckResultSchema, record.check)) {
      snapshot.check = Value.Parse(CheckResultSchema, record.check);
    } else if (record.type === "run_ended") {
      if (Value.Check(UsageSchema, record.usage)) snapshot.usage = Value.Parse(UsageSchema, record.usage);
      if (Value.Check(EndingSchema, record.ending)) {
        const ending = Value.Parse(EndingSchema, record.ending);
        snapshot.state = ending.state;
        if (ending.reason !== undefined) snapshot.reason = ending.reason;
        if (Value.Check(PrivateFileRemovalFailure, record.privateFileRemovalFailure)) {
          snapshot.privateFileRemovalFailure = Value.Parse(PrivateFileRemovalFailure, record.privateFileRemovalFailure);
        }
        unfinished.delete(id);
        waiting.delete(id);
      }
    }
  }
  // Owner decision 2026-12-04: the journal holds only the redacted assignment, so a queued run is never started from it.
  for (const id of waiting) {
    unfinished.delete(id);
    const snapshot = restored.get(id);
    if (snapshot !== undefined) { snapshot.state = "failed"; snapshot.reason = QUEUED_AT_RESTART; }
    await journal.append({ type: "run_ended", run: id, ending: { state: "failed", reason: QUEUED_AT_RESTART } });
  }
  for (const id of unfinished) {
    await reapProcess(children.get(id));
    const failure = cleanupFailures.get(id);
    const snapshot = restored.get(id);
    if (failure !== undefined && snapshot !== undefined) snapshot.privateFileRemovalFailure = failure;
    await journal.append({
      type: "run_ended", run: id,
      ending: { state: "interrupted", reason: "supervisor stopped before recording an ending" },
      ...(failure === undefined ? {} : { privateFileRemovalFailure: failure }),
    });
  }
  return restored;
}

async function restoreWriters(journal: Journal): Promise<void> {
  const writers = new Map<string, { ended: boolean; released: boolean; checked: boolean; workspace?: WriterWorkspace }>();
  for (const record of journal.records) {
    if (typeof record.writer !== "string") continue;
    const state = writers.get(record.writer) ?? { ended: false, released: false, checked: false };
    if (record.type === "writer_ended") state.ended = true;
    if (record.type === "writer_lease_released") state.released = true;
    if (record.type === "writer_integration_checked") state.checked = true;
    if ((record.type === "writer_copy_planned" || record.type === "writer_copy_created")
      && typeof record.repository === "string" && typeof record.directory === "string" && typeof record.base === "string") {
      state.workspace = {
        repository: record.repository,
        directory: record.directory,
        base: record.base,
        stateFile: path.join(path.dirname(record.directory), ".writer-state", `${path.basename(record.directory)}.json`),
      };
    }
    writers.set(record.writer, state);
  }
  const queued = new Set<string>();
  for (const record of journal.records) {
    if (record.type === "writer_queued" && typeof record.writer === "string") queued.add(record.writer);
  }
  for (const writer of queued) {
    const state = writers.get(writer);
    if (state?.ended) continue;
    if (state?.checked && state.workspace !== undefined) await markWriterWorkspaceIntegrated(state.workspace);
    if (!state?.released) await journal.append({ type: "writer_lease_released", writer, recovered: true });
    await journal.append({ type: "writer_ended", writer, state: "interrupted" });
  }
}

function restoreAcceptedRuns(records: readonly Record<string, unknown>[]): Map<RunId, SavedRun> {
  const saved = new Map<RunId, SavedRun>();
  for (const record of records) {
    if (!Value.Check(RunId, record.run)) continue;
    const run = Value.Parse(RunId, record.run);
    if (record.type === "checked") {
      const tree = typeof record.check === "object" && record.check !== null && "tree" in record.check ? record.check.tree : undefined;
      if (typeof tree === "string") saved.get(run)?.trees.push(tree);
      continue;
    }
    if (record.type !== "run_accepted" || !Value.Check(AssignmentSchema, record.assignment) || !Value.Check(AgentTypeSchema, record.agent)) continue;
    if (Value.Check(RunId, record.resumes)) {
      const resumed = saved.get(Value.Parse(RunId, record.resumes));
      if (resumed) resumed.resumedBy = run;
    }
    saved.set(run, {
      assignment: Value.Parse(AssignmentSchema, record.assignment),
      agent: Value.Parse(AgentTypeSchema, record.agent),
      trees: typeof record.tree === "string" ? [record.tree] : [],
    });
  }
  return saved;
}

/** Node's recursive mkdir reports a read-only directory as ENOENT, so say plainly why startup cannot write there. */
async function requireWritable(stateDir: string): Promise<void> {
  try {
    await access(stateDir, constants.W_OK);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EROFS") throw new Error(`EROFS: state directory is read-only: ${stateDir}`, { cause: error });
    throw error;
  }
}

export async function createSupervisor(options: SupervisorOptions): Promise<Supervisor> {
  const problem = problemWithAgents(options.agents);
  if (problem) throw new Error(problem);
  const created = await mkdir(options.stateDir, { recursive: true, mode: 0o700 });
  if (created !== undefined) {
    const parent = await open(path.dirname(created), "r");
    try { await parent.sync(); } finally { await parent.close(); }
  }
  const stateDir = await realpath(options.stateDir);
  await requireWritable(stateDir);
  const stateLock = await openStateLock(stateDir);
  let journal: Journal;
  let logger: RunLogger = { append: async () => {}, status: () => ({ available: false, gap: true }) };
  let restoredRuns = new Map<RunId, RunSnapshot>();
  let cleanupFailures = new Map<RunId, PrivateFileRemovalFailureType>();
  let panes: ViewerPanes = createViewerPanes(null, 0, async () => {});
  try {
    journal = await openJournal(stateDir);
    logger = await openJsonlLog(stateDir).catch(() => logger);
    cleanupFailures = await removeDeadAssignments(stateDir, journal.records, identifyProcess);
    await journal.append({ type: "supervisor_opened", format: 1, process: await identifyProcess(process.pid) });
    restoredRuns = await restoreRuns(journal, cleanupFailures);
    for (const [id, snapshot] of restoredRuns) {
      if (snapshot.state !== "interrupted" || journal.records.some((record) => record.type === "run_ended" && record.run === id)) continue;
      await logger.append(id, {
        kind: "transition",
        event: "recovery_interrupted",
        from: "running",
        to: "interrupted",
        reason: snapshot.reason ?? "supervisor stopped before recording an ending",
        counters: { requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cost: 0, retries: 0, reminders: 0, challenges: 0, repairs: 0, denials: 0, deadlineFires: 0, checkTimeMs: 0 },
      }).catch(() => {});
    }
    await restoreWriters(journal);
    panes = await openViewerPanes(options.panes, journal);
    // Every restored run has ended, so its kept viewer is done; so has every run another session's log records an ending for.
    await panes.sweep(new Set([...restoredRuns.keys(), ...endedIn(options.panes?.otherEventLogs ?? [])]));
  } catch (error) {
    await stateLock.close();
    throw error;
  }
  const frozenDir = path.join(stateDir, "frozen");
  await mkdir(frozenDir, { recursive: true, mode: 0o700 });
  const scopeDir = path.join(stateDir, "scope-baselines");
  await mkdir(scopeDir, { recursive: true, mode: 0o700 });
  await chmod(scopeDir, 0o700);

  const inherited = readInheritedEnvironment();
  const bwrap = probeBwrap(options.containment?.bwrapPath);
  const writablePaths = [...(options.containment?.writablePaths ?? [])];
  for (const writable of writablePaths) {
    if (!path.isAbsolute(writable)) throw new Error(`a writable path must be absolute: ${writable}`);
  }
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
  const checkSandbox = prepareCheckSandbox(options.containment?.checks ?? {}, inherited.PATH);
  if (bwrap.available && checkSandbox.scopeUnavailable) {
    await journal.append({ type: "check_limits_note", reason: checkSandbox.scopeUnavailable });
  }
  const judging = createJudge(trees, createRunCommand(startProcess, inherited, bwrap, checkSandbox));
  const privateFiles = createPrivateFiles(path.join(stateDir, "assignments"));
  const compareToState = createCompareTo(stateDir);
  const runs = new Map<RunId, DrivenRun>();
  const saved = restoreAcceptedRuns(journal.records);
  const resuming = new Set<RunId>();
  /** Runs that have not ended, including those not yet accepted. */
  const active = new Set<DrivenRun>();
  const writerCoordinators = new Set<MultiAgentCoordinator>();
  const writerFacts: Record<string, unknown>[] = [];
  const liveAssignments = new Map<string, Promise<RunId>>();
  const completed = new Map<string, { id: RunId; tree: string }[]>();
  const listeners = new Set<(snapshot: RunSnapshot) => void>();
  const memory = options.memory ?? procMeminfo;
  const memoryFloor = options.limits?.memoryFloor ?? DEFAULT_MEMORY_FLOOR;
  const queue = createRunQueue({
    maxLive: options.limits?.maxLive ?? defaultMaxLive(memory),
    // A failed reading never holds starts back.
    roomToStart: () => {
      const reading = memory.read();
      return reading === undefined || reading.availableBytes > memoryFloor * reading.totalBytes;
    },
    retryLater: (again) => void (options.clock ?? systemClock).schedule(MEMORY_RETRY_MS, again),
  });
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

  function begin(id: RunId, assignment: Assignment, agent: AgentType, accepted: AcceptedRoot, acceptedTree?: string, resumes?: RunId, rootDirectoryFd?: number, changedTreeAccepted?: { saved: string[] }): DrivenRun {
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
    // The queue timeout stops this run itself, not whatever `runs` holds under its id, and goes when the run ends (ticket 17).
    let queueTimer: { cancel(): void } | undefined;
    const driven: DrivenRun = driveRun({
      id, assignment, agent, ...(acceptedTree === undefined ? {} : { acceptedTree }),
      ...(resumes === undefined ? {} : { resumes }),
      ...(changedTreeAccepted === undefined ? {} : { changedTreeAccepted }), journal, logger, announce, redact,
      startChild: async (onActivity, onProgress, onLoopStop, onDenial, onToolCall) => {
        scope = await captureScope(root, path.join(scopeDir, `${id}-baseline`));
        return startWithPrivateFile(privateFile, JSON.stringify(config), (written) => {
          const extra = readExtraEnvironment();
          return startChild({
            command: buildPiCommand(options.pi ?? ["pi"], agent),
            directory: root,
            ...(rootDirectoryFd === undefined ? {} : { rootDirectoryFd }),
            env: { ...inherited, ...extra, [CHILD_CONFIG_ENV]: JSON.stringify(written) },
            containment: { path: bwrap.path, available: bwrap.available, ...(writablePaths.length === 0 ? {} : { writablePaths }) },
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
            onActivity,
            onProgress,
            onDenial,
            onToolCall,
            onLoopStop,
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
      takeTurn: (start) => {
        const queueTimeoutMs = options.limits?.queueTimeoutMs;
        const admitted = queue.enter(id, () => { queueTimer?.cancel(); start(); });
        if (!admitted && queueTimeoutMs !== undefined) {
          queueTimer = (options.clock ?? systemClock).schedule(queueTimeoutMs, () => driven.requestStop({
            state: "cancelled",
            reason: `waited in the queue longer than queueTimeoutMs (${queueTimeoutMs} ms)`,
          }));
        }
        return admitted;
      },
      queuePosition: () => queue.position(id),
    });
    const cancelQueueTimer = () => queueTimer?.cancel();
    driven.ended.then(cancelQueueTimer, cancelQueueTimer);
    return driven;
  }

  const eventLog = path.join(stateDir, "logs", "events.jsonl");
  const viewerFor = (id: RunId): readonly string[] => options.panes?.viewer?.({ id, eventLog })
    ?? [process.execPath, path.join(import.meta.dirname, "viewer.ts"), "--events", eventLog, "--run", id,
      // A Ghostty window can't be closed from outside, so a kept viewer waits for a key instead (decision 5).
      ...(panes.status().backend === "ghostty" ? ["--wait-key"] : [])];

  async function closeEverything(): Promise<void> {
    await Promise.all([...writerCoordinators].map((coordinator) => coordinator.close()));
    for (const run of active) run.requestStop({ state: "cancelled", reason: "the supervisor was closed" });
    await Promise.allSettled([...active].map((run) => run.ended));
    await Promise.allSettled([...runs.values()].map((run) => run.idle()));
    await panes.idle();
    try {
      await journal.append({ type: "supervisor_closed" }).catch(() => {}); // a failed journal was reported by its runs
      await journal.close();
    } finally {
      await stateLock.close();
    }
  }

  async function spawnAssignment(
    given: Assignment,
    force: boolean,
    agentOverride?: AgentType,
    resumes?: RunId,
    expectedTrees?: readonly string[],
    acceptChangedTree = false,
    pane = true,
  ): Promise<{ id: RunId; reused: boolean }> {
    const offered = structuredClone(given);
    const key = liveKey(offered);
    const existing = liveAssignments.get(key);
    if (existing && !force) return { id: await existing, reused: true };
    let reusedFinished = false;
    const pending = Promise.resolve().then(async () => {
      const agents = agentOverride === undefined ? options.agents : { ...options.agents, [offered.agent]: agentOverride };
      const admission = await admitAssignment(offered, agents, resolveDirectory, compareToState);
      if (closing) throw new Error("the supervisor is closed");
      if (admission.kind === "refused") throw new Error(admission.reason);
      const deadline = AbortSignal.timeout(admission.assignment.check?.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const acceptedTree = await trees.identify(admission.root, deadline).catch(() => null);
      const changed = expectedTrees !== undefined && (acceptedTree === null || !expectedTrees.includes(acceptedTree));
      if (changed && (acceptedTree === null || !acceptChangedTree)) throw new Error("the tree changed since the last saved tree");
      const changedTreeAccepted = changed && expectedTrees !== undefined ? { saved: [...expectedTrees] } : undefined;
      const fingerprint = resultKey(admission.assignment, admission.agent);
      if (!force && admission.assignment.check) {
        const currentTree = acceptedTree;
        const previous = completed.get(fingerprint)?.find((item) => item.tree === currentTree);
        if (previous) {
          reusedFinished = true;
          if (liveAssignments.get(key) === pending) liveAssignments.delete(key);
          return previous.id;
        }
      }
      const id = Value.Parse(RunId, randomUUID());
      if (!bwrap.available && !options.containment?.allowUncontained) {
        await journal.append({ type: "containment_refused", run: id, reason: bwrap.reason });
        throw new Error(bwrap.reason);
      }
      if (!bwrap.available) await journal.append({ type: "uncontained_allowed", run: id, reason: bwrap.reason });
      let rootDirectoryFd: number | undefined;
      if (bwrap.available) {
        try { rootDirectoryFd = fs.openSync(admission.root.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW); }
        catch (error) { throw new Error(`the accepted root could not be opened: ${String(error)}`); }
      }
      let run: DrivenRun;
      try { run = begin(id, admission.assignment, admission.agent, admission.root, acceptedTree ?? undefined, resumes, rootDirectoryFd, changedTreeAccepted); }
      catch (error) { if (rootDirectoryFd !== undefined) fs.closeSync(rootDirectoryFd); throw error; }
      active.add(run);
      const forget = () => {
        void active.delete(run);
        queue.leave(id);
        if (rootDirectoryFd !== undefined) fs.closeSync(rootDirectoryFd);
        if (liveAssignments.get(key) === pending) liveAssignments.delete(key);
      };
      run.ended.then(forget, forget);
      run.ended.then(() => {
        const snapshot = run.snapshot();
        if (snapshot.state !== "done" || snapshot.check?.outcome !== "passed") return;
        const results = completed.get(fingerprint) ?? [];
        if (!results.some((item) => item.id === id)) results.push({ id, tree: snapshot.check.tree });
        completed.set(fingerprint, results);
      }, () => {});
      await run.accepted;
      runs.set(id, run);
      if (pane) {
        // A queued run gets its viewer when it starts, so the pane cap counts only live runs (ticket 17).
        let opened = false;
        const open = (snapshot: RunSnapshot): void => {
          if (opened || snapshot.id !== id || !["starting", "running", "judging"].includes(snapshot.state)) return;
          opened = true;
          listeners.delete(open);
          panes.started(id, viewerFor(id));
        };
        listeners.add(open);
        open(run.snapshot());
        const ended = () => {
          listeners.delete(open);
          if (opened) panes.ended(id, run.snapshot().state);
        };
        run.ended.then(ended, ended);
      }
      return id;
    });
    liveAssignments.set(key, pending);
    try {
      return { id: await pending, reused: reusedFinished };
    } catch (error) {
      if (liveAssignments.get(key) === pending) liveAssignments.delete(key);
      throw error;
    }
  }

  return {
    spawn: (given, { force = false, pane = true } = {}) => spawnAssignment(given, force, undefined, undefined, undefined, false, pane),
    async resume(id, { acceptChangedTree = false } = {}) {
      const previous = saved.get(id);
      const snapshot = restoredRuns.get(id);
      if (!previous || snapshot?.state !== "interrupted") throw new Error(`run ${id} is not an interrupted saved run`);
      if (previous.trees.length === 0) throw new Error(`run ${id} has no saved tree to resume`);
      if (previous.resumedBy !== undefined) throw new Error(`run ${id} was already resumed by run ${previous.resumedBy}`);
      if (resuming.has(id)) throw new Error(`run ${id} is already being resumed`);
      resuming.add(id);
      try {
        const started = await spawnAssignment(previous.assignment, true, previous.agent, id, previous.trees, acceptChangedTree);
        previous.resumedBy = started.id;
        return { id: started.id, reused: false };
      } finally {
        resuming.delete(id);
      }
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
    list: () => [...restoredRuns.values(), ...[...runs.values()].map((run) => run.snapshot())],
    doctor: () => ({ ...describeSupervisor(restoredRuns, runs, [...journal.records, ...writerFacts], bwrap, logger.status()), panes: panes.status() }),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    multiAgent(coordinatorOptions) {
      if (closing) throw new Error("the supervisor is closed");
      // journal.records holds only prior segments; doctor also needs this session's writer facts.
      const recording: Journal = {
        records: journal.records,
        append: async (fact) => { await journal.append(fact); writerFacts.push({ ...fact }); },
        close: () => journal.close(),
      };
      const coordinator = makeMultiAgentCoordinator(coordinatorOptions, recording);
      writerCoordinators.add(coordinator);
      return coordinator;
    },
    close: () => (closing ??= closeEverything()),
  };
}

function describeSupervisor(
  restored: ReadonlyMap<RunId, RunSnapshot>,
  active: ReadonlyMap<RunId, DrivenRun>,
  records: readonly Record<string, unknown>[],
  containment: { available: boolean; reason?: string },
  logging: { available: boolean; gap: boolean },
): Omit<SupervisorDoctor, "panes"> {
  const snapshots = [...restored.values(), ...[...active.values()].map((run) => run.snapshot())];
  const orphans = snapshots.filter((run) => run.state === "interrupted").map((run) => ({
    id: run.id,
    reason: run.reason ?? "run was interrupted before a terminal record",
  }));
  const workspaces = new Map<string, SupervisorDoctor["worktrees"][number]["state"]>();
  const writerDirectories = new Map<string, string>();
  for (const record of records) {
    if (typeof record.writer !== "string") continue;
    if ((record.type === "writer_copy_planned" || record.type === "writer_copy_created") && typeof record.directory === "string") {
      writerDirectories.set(record.writer, record.directory);
      workspaces.set(record.directory, "active");
    }
    const directory = writerDirectories.get(record.writer);
    if (directory === undefined) continue;
    if (record.type === "writer_integration_checked") workspaces.set(directory, "integrated");
    if (record.type === "writer_ended" && workspaces.get(directory) === "active") {
      workspaces.set(directory, "abandoned");
    }
  }
  return {
    runs: snapshots,
    orphans,
    worktrees: [...workspaces].map(([directory, state]) => ({ directory, state })),
    containment: {
      available: containment.available,
      ...(containment.reason === undefined ? {} : { reason: containment.reason }),
    },
    logging,
  };
}

function restoredSnapshot(records: readonly Record<string, unknown>[], id: RunId): RunSnapshot | undefined {
  const accepted = records.find((record) => record.type === "run_accepted" && record.run === id);
  if (accepted === undefined || !Value.Check(AssignmentSchema, accepted.assignment)) return undefined;
  const { agent, task, root } = Value.Parse(AssignmentSchema, accepted.assignment);
  return { id, agent, task, root, state: "failed", liveness: { activityCount: 0, progressCount: 0 } };
}
