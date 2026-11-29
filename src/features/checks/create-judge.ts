// Runs a check on a frozen copy and says what it proved. A fault of the check is `unavailable`, never `failed`.
import type { CommandOutcome, RunCommand } from "../../ports/command.ts";
import type { AcceptedRoot, FrozenTree, FrozenTrees } from "../../ports/frozen-trees.ts";
import type { Check } from "../../schema/assignment.ts";
import type { CheckResult } from "../../schema/check-result.ts";

export interface Judge {
  judge(options: { check: Check; root: AcceptedRoot; name: string; signal: AbortSignal }): Promise<CheckResult>;
  /** Says why `root` is no longer the judged tree, or null if it still is. Takes at most as long as the check may. */
  compare(options: { check: Check; root: AcceptedRoot; tree: string; signal: AbortSignal }): Promise<string | null>;
}

export const DEFAULT_TIMEOUT_MS = 10 * 60_000;

/** Checks run one at a time: grading several trees at once broke the prototype's grader. */
export function createJudge(trees: FrozenTrees, runCommand: RunCommand): Judge {
  let turn: Promise<void> = Promise.resolve();

  /** Freezing the root counts towards the check's time. */
  async function judge({ check, root, name, signal }: Parameters<Judge["judge"]>[0]): Promise<CheckResult> {
    const timeoutMs = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    let frozen: FrozenTree;
    try {
      frozen = await trees.freeze(root, name, AbortSignal.any([signal, timeout]));
    } catch (error) {
      if (timeout.aborted) return unavailable(null, `the root could not be frozen within ${timeoutMs} ms`);
      return unavailable(null, `the root could not be frozen: ${String(error)}`);
    }
    try {
      const left = Math.max(1, Math.ceil(deadline - performance.now()));
      const outcome = await runCommand({ command: check.command, directory: frozen.directory, timeoutMs: left, signal });
      return conclude(outcome, frozen.tree, timeoutMs, check.minTests);
    } finally {
      await frozen.discard();
    }
  }

  async function compare({ check, root, tree, signal }: Parameters<Judge["compare"]>[0]): Promise<string | null> {
    const timeoutMs = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const now = await trees.identify(root, AbortSignal.any([signal, timeout]));
      return now === tree ? null : "the root changed while it was being judged";
    } catch (error) {
      if (timeout.aborted) return `the root could not be read again within ${timeoutMs} ms`;
      return `the root could not be read again after it was judged: ${String(error)}`;
    }
  }

  async function judgeInTurn(options: Parameters<Judge["judge"]>[0]): Promise<CheckResult> {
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
  }

  return { judge: judgeInTurn, compare };
}

function conclude(outcome: CommandOutcome, tree: string, timeoutMs: number, minTests?: number): CheckResult {
  switch (outcome.kind) {
    case "exited":
      return concludeExit(outcome.exitCode, tree, outcome.output, minTests);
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

function concludeExit(exitCode: number, tree: string, output: string, minTests?: number): CheckResult {
  if (exitCode === 0 && minTests !== undefined) {
    const reported = /^ℹ pass (\d+)$/m.exec(output)?.[1];
    if (reported === undefined) return { outcome: "failed", exitCode: 1, tree, output: `${output}\nminimum test count requires a Node test summary`, };
    if (Number(reported) < minTests) return { outcome: "failed", exitCode: 1, tree, output: `${output}\nminimum test count ${minTests} not met: ${reported} passed` };
  }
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
