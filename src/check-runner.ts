// Runs a check command and says what it proved.
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import path from "node:path";
import { unlessAborted } from "./abort.ts";
import { freeze } from "./frozen-copy.ts";
import type { Check, CheckResult } from "./types.ts";

const OUTPUT_TAIL = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DRAIN_MS = 500;

/** Checks run one at a time: grading several trees at once broke the prototype's grader. */
export function createJudge(): typeof judge {
  let turn: Promise<void> = Promise.resolve();
  return async (options) => {
    const previous = turn;
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    turn = previous.then(() => released);
    try {
      await unlessAborted(previous, options.signal);
      return await judge(options);
    } finally {
      release();
    }
  };
}

/** Freezes `root` in a new directory `copy`, runs the check there, and removes the copy. */
async function judge(options: {
  check: Check;
  root: string;
  copy: string;
  env: Readonly<Record<string, string>>;
  signal: AbortSignal;
}): Promise<CheckResult> {
  let tree: string | null = null;
  try {
    tree = await freeze(options.root, options.copy, options.signal);
    // Without the ceiling, git in a copy that has no .git would find a repository above it.
    const env = { ...options.env, GIT_CEILING_DIRECTORIES: path.dirname(options.copy) };
    return { ...(await runCommand(options.check, options.copy, env, options.signal)), tree };
  } catch (error) {
    return { ...unavailable(`the check could not be set up: ${String(error)}`), tree };
  } finally {
    await rm(options.copy, { recursive: true, force: true }).catch(() => {}); // litter, not a verdict
  }
}

type CommandResult = Omit<CheckResult, "tree">;

const unavailable = (reason: string, output = ""): CommandResult => ({ outcome: "unavailable", exitCode: null, output, reason });

function runCommand(
  check: Check,
  cwd: string,
  env: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<CommandResult> {
  const [file, ...args] = check.command;
  if (file === undefined) return Promise.resolve(unavailable("the check command is empty"));
  const timeoutMs = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve) => {
    let output = "";
    let late = false;
    let stopped = false;
    // Its own process group, so that ending it ends what it started (a setsid descendant escapes: ticket 03).
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const collect = (d: string) => (output = (output + d).slice(-OUTPUT_TAIL));
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const killGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is already empty */ }
    };
    const timer = setTimeout(() => { late = true; killGroup(); }, timeoutMs);
    const onAbort = () => { stopped = true; killGroup(); };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const settle = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
    child.once("error", (error) => {
      settle();
      resolve(unavailable(`the check could not start: ${error.message}`));
    });
    child.once("exit", (exitCode, killedBy) => {
      settle();
      killGroup();
      // An escaped descendant may hold the pipes open; the verdict must not wait for it.
      const drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, DRAIN_MS);
      child.once("close", () => {
        clearTimeout(drain);
        if (late) resolve(unavailable(`the check timed out after ${timeoutMs} ms`, output));
        else if (stopped) resolve(unavailable("the check was stopped", output));
        else if (killedBy) resolve(unavailable(`the check was killed by ${killedBy}`, output));
        // By shell convention: the command could not be executed, or was not found.
        else if (exitCode === 126 || exitCode === 127) resolve(unavailable(`the check could not start (exit ${exitCode})`, output));
        else resolve({ outcome: exitCode === 0 ? "passed" : "failed", exitCode, output });
      });
    });
  });
}
