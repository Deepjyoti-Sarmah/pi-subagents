// Runs a check on a frozen copy and says what it proved. A fault of the check is `unavailable`, never `failed`.
import type { CommandOutcome, RunCommand } from "../../ports/command.ts";
import type { FrozenTree, FrozenTrees } from "../../ports/frozen-trees.ts";
import type { Check } from "../../schema/assignment.ts";
import type { CheckResult } from "../../schema/check-result.ts";

export type Judge = (options: { check: Check; root: string; name: string; signal: AbortSignal }) => Promise<CheckResult>;

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** Checks run one at a time: grading several trees at once broke the prototype's grader. */
export function createJudge(trees: FrozenTrees, runCommand: RunCommand): Judge {
  let turn: Promise<void> = Promise.resolve();

  async function judge({ check, root, name, signal }: Parameters<Judge>[0]): Promise<CheckResult> {
    let frozen: FrozenTree;
    try {
      frozen = await trees.freeze(root, name, signal);
    } catch (error) {
      return unavailable(null, `the root could not be frozen: ${String(error)}`);
    }
    const timeoutMs = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    try {
      const outcome = await runCommand({ command: check.command, directory: frozen.directory, timeoutMs, signal });
      return conclude(outcome, frozen.tree, timeoutMs);
    } finally {
      await frozen.discard();
    }
  }

  return async (options) => {
    const previous = turn;
    const mine = Promise.withResolvers<void>();
    turn = previous.then(() => mine.promise);
    try {
      await Promise.race([previous, aborted(options.signal)]);
      if (options.signal.aborted) return unavailable(null, "the check was stopped before its turn");
      return await judge(options);
    } finally {
      mine.resolve();
    }
  };
}

function conclude(outcome: CommandOutcome, tree: string, timeoutMs: number): CheckResult {
  switch (outcome.kind) {
    case "exited":
      return concludeExit(outcome.exitCode, tree, outcome.output);
    case "killed":
      return unavailable(tree, `the check was killed by ${outcome.signal}`, outcome.output);
    case "timed_out":
      return unavailable(tree, `the check timed out after ${timeoutMs} ms`, outcome.output);
    case "stopped":
      return unavailable(tree, "the check was stopped", outcome.output);
    case "unstartable":
      return unavailable(tree, `the check could not start: ${outcome.reason}`);
    default:
      return outcome satisfies never;
  }
}

function concludeExit(exitCode: number, tree: string, output: string): CheckResult {
  if (exitCode === 0) return { outcome: "passed", exitCode, tree, output };
  // By shell convention: the command could not be executed, or was not found.
  if (exitCode === 126 || exitCode === 127) return unavailable(tree, `the check could not start (exit ${exitCode})`, output);
  return { outcome: "failed", exitCode, tree, output };
}

const unavailable = (tree: string | null, reason: string, output = ""): CheckResult =>
  ({ outcome: "unavailable", exitCode: null, tree, output, reason });

function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}
