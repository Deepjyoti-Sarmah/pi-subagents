import path from "node:path";
import type { RunCommand } from "../../ports/command.ts";
import type { StartProcess } from "../../ports/start-process.ts";

const OUTPUT_TAIL = 64 * 1024;

export function createRunCommand(startProcess: StartProcess, env: Readonly<Record<string, string>>): RunCommand {
  return async ({ command, directory, timeoutMs, signal }) => {
    let output = "";
    const collector = () => {
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      return (data: Uint8Array) => { output = (output + decoder.decode(data, { stream: true })).slice(-OUTPUT_TAIL); };
    };
    const start = await startProcess({
      command: [
        "bwrap", "--unshare-pid", "--as-pid-1", "--die-with-parent", "--ro-bind", "/", "/",
        "--bind", directory, directory, "--proc", "/proc", "--dev", "/dev",
        "--chdir", directory, "--", ...command,
      ],
      directory: "/", input: "none",
      // Without the ceiling, git in a copy that has no .git would find a repository above it.
      env: { ...env, GIT_CEILING_DIRECTORIES: path.dirname(directory) },
      group: "own", // so that ending it ends what it started (a setsid descendant escapes: ticket 03)
      onOutput: collector(),
      onErrors: collector(),
    });
    if (start.kind === "unstartable") return start;
    const running = start.process;
    let cutShort: "timed_out" | "stopped" | null = null;
    const cut = (why: "timed_out" | "stopped") => {
      cutShort ??= why;
      running.kill();
    };
    const timer = setTimeout(() => cut("timed_out"), timeoutMs);
    const onAbort = () => cut("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const { code, signal: killedBy } = await running.exited;
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    running.kill(); // what it left in its group
    await running.ended;
    if (cutShort) return { kind: cutShort, output };
    if (code === null) return { kind: "killed", signal: killedBy ?? "an unknown signal", output };
    return { kind: "exited", exitCode: code, output };
  };
}
