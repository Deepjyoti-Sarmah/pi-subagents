export type RunId = string;

/** Built-in pi tools a child may be given. Anything else is refused. */
export type ToolName = "read" | "grep" | "find" | "ls" | "write" | "edit";

export interface AgentType {
  model: string;
  tools: readonly ToolName[];
}

/** A command the supervisor runs itself, in a frozen copy of the root. Exit 0 passes. */
export interface Check {
  command: readonly string[];
  timeoutMs?: number;
}

export interface Assignment {
  /** Name of an agent type given to createSupervisor. */
  agent: string;
  task: string;
  /** Directory the child works in. */
  root: string;
  /** Root-relative files or directories the child may change. Default: the whole root. */
  scope?: readonly string[];
  check?: Check;
  limits?: { wallMs?: number };
}

export type TerminalState =
  | "done" | "unverified" | "blocked" | "failed" | "cancelled" | "timed_out" | "crashed" | "interrupted";
export type RunState = "starting" | "running" | "judging" | TerminalState;

/** What the child said through `finish`. Never evidence. */
export interface Claim {
  status: "done" | "blocked";
  summary: string;
  evidence: string;
}

export interface CheckResult {
  /** `unavailable`: the check could not complete, which says nothing about the work. */
  outcome: "passed" | "failed" | "unavailable";
  exitCode: number | null;
  /** Identity of the frozen copy the check judged. */
  tree: string | null;
  /** Tail of stdout and stderr, in arrival order. */
  output: string;
  reason?: string;
}

export interface RunSnapshot {
  id: RunId;
  agent: string;
  task: string;
  root: string;
  state: RunState;
  /** Why the run ended as it did, when the state alone does not say. */
  reason?: string;
  claim?: Claim;
  check?: CheckResult;
}

export interface Supervisor {
  spawn(assignment: Assignment): Promise<{ id: RunId; reused: boolean }>;
  wait(ids: readonly RunId[], options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<RunSnapshot[]>;
  check(id: RunId): RunSnapshot;
  cancel(ids: readonly RunId[]): Promise<RunSnapshot[]>;
  list(): RunSnapshot[];
  subscribe(listener: (snapshot: RunSnapshot) => void): () => void;
  close(): Promise<void>;
}

export interface SupervisorOptions {
  /** Directory for the journal and frozen copies. Never inside a run's root. */
  stateDir: string;
  agents: Readonly<Record<string, AgentType>>;
  /** Command that starts pi. Default: ["pi"]. */
  pi?: readonly string[];
  /** Environment added to the allowlist every child gets. Never journaled. */
  env?: Readonly<Record<string, string>>;
}
