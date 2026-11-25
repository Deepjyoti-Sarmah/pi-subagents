export type CommandOutcome =
  | { kind: "exited"; exitCode: number; output: string }
  | { kind: "killed"; signal: string; output: string }
  | { kind: "timed_out"; output: string }
  | { kind: "stopped"; output: string }
  | { kind: "unstartable"; reason: string };

/** Runs a command to its end, its deadline or the signal. Nothing in its process group outlives the call. */
export type RunCommand = (options: {
  command: readonly string[];
  directory: string;
  timeoutMs: number;
  signal: AbortSignal;
}) => Promise<CommandOutcome>;
