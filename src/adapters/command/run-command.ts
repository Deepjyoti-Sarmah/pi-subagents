import { spawn } from "node:child_process";
import path from "node:path";
import type { CommandOutcome, RunCommand } from "../../ports/command.ts";

const OUTPUT_TAIL = 64 * 1024;
const DRAIN_MS = 500;

export function createRunCommand(env: Readonly<Record<string, string>>): RunCommand {
  return ({ command: [file, ...args], directory, timeoutMs, signal }) => {
    if (!file) return Promise.resolve({ kind: "unstartable", reason: "the command is empty" });
    const { promise, resolve } = Promise.withResolvers<CommandOutcome>();
    let output = "";
    let cutShort: "timed_out" | "stopped" | null = null;
    const child = startGroup(file, args, directory, env);
    if (!child) return Promise.resolve({ kind: "unstartable", reason: `${file} cannot be executed with these arguments` });
    const collect = (d: string) => { output = (output + d).slice(-OUTPUT_TAIL); };
    child.stdout.setEncoding("utf8").on("data", collect);
    child.stderr.setEncoding("utf8").on("data", collect);
    const killGroup = () => {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* the group is already empty */ }
    };
    const cut = (why: "timed_out" | "stopped") => {
      cutShort ??= why;
      killGroup();
    };
    const timer = setTimeout(() => cut("timed_out"), timeoutMs);
    const onAbort = () => cut("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    };
    child.once("error", (error) => {
      settle();
      resolve({ kind: "unstartable", reason: error.message });
    });
    child.once("exit", (exitCode, killedBy) => {
      settle();
      killGroup();
      // An escaped descendant may hold the pipes open; the outcome must not wait for it.
      const drain = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, DRAIN_MS);
      child.once("close", () => {
        clearTimeout(drain);
        if (cutShort) resolve({ kind: cutShort, output });
        else if (exitCode === null) resolve({ kind: "killed", signal: killedBy ?? "an unknown signal", output });
        else resolve({ kind: "exited", exitCode, output });
      });
    });
    return promise;
  };
}

/** Its own process group, so that ending it ends what it started (a setsid descendant escapes: ticket 03). */
function startGroup(file: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string>>) {
  // Without the ceiling, git in a copy that has no .git would find a repository above it.
  const bounded = { ...env, GIT_CEILING_DIRECTORIES: path.dirname(cwd) };
  try {
    return spawn(file, args, { cwd, env: bounded, stdio: ["ignore", "pipe", "pipe"], detached: true });
  } catch {
    return null; // for example a NUL in an argument
  }
}
