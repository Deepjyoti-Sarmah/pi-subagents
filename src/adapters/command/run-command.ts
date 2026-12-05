import path from "node:path";
import { constants as osConstants } from "node:os";
import type { RunCommand } from "../../ports/command.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { hidingArguments, managerEnvironment, type CheckSandbox } from "./check-sandbox.ts";

type BwrapCapability = { available: true; path: string } | { available: false; path: string; reason: string };

const OUTPUT_TAIL = 64 * 1024;
const STATUS_MARKER = /\nPI_SUBAGENT_STATUS ([0-9a-f-]{36}) (signal|start) ([A-Z0-9]+)\n/g;
// kill(-1) ends everything left in bwrap's PID namespace. Outside one it would kill every
// process the user owns (it logged the whole desktop out), so the uncontained wrapper never sends it.
const checkWrapper = (contained: boolean) => [
  'const { spawn } = require("node:child_process");',
  'const { randomUUID } = require("node:crypto");',
  'const token = randomUUID();',
  // process.exit drops writes still queued to a pipe, so it waits until both streams have flushed.
  'const flushThenExit = code => process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));',
  'const report = (kind, value, code) => process.stderr.write(`\\nPI_SUBAGENT_STATUS ${token} ${kind} ${value}\\n`, () => flushThenExit(code));',
  'const child = spawn(process.argv[1], process.argv.slice(2), { stdio: ["inherit", "pipe", "pipe"] });',
  'child.stdout.on("data", data => process.stdout.write(data));',
  'child.stderr.on("data", data => process.stderr.write(data));',
  'child.once("error", error => report("start", error.code || "UNKNOWN", 127));',
  `child.once("exit", (code, signal) => { child.stdout.destroy(); child.stderr.destroy(); ${contained ? 'try { process.kill(-1, "SIGKILL"); } catch {} ' : ""}signal ? report("signal", signal, code ?? 1) : flushThenExit(code ?? 1); });`,
].join("\n");
export function createRunCommand(startProcess: StartProcess, env: Readonly<Record<string, string>>, containment: BwrapCapability, sandbox: CheckSandbox): RunCommand {
  return async ({ command, directory, timeoutMs, signal }) => {
    let output = "";
    const collector = () => {
      const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
      return (data: Uint8Array) => { output = (output + decoder.decode(data, { stream: true })).slice(-OUTPUT_TAIL); };
    };
    // Without the ceiling, git in a copy that has no .git would find a repository above it.
    const checkEnv = { ...env, GIT_CEILING_DIRECTORIES: path.dirname(directory) };
    const checkCommand = [process.execPath, "-e", checkWrapper(containment.available), ...command];
    const start = await startProcess({
      command: containment.available ? [
        // systemd-run execs bwrap in place, so the pid and group stay the ones started here.
        ...(sandbox.scope ?? []),
        containment.path, "--unshare-pid", "--as-pid-1", "--die-with-parent", "--ro-bind", "/", "/",
        ...hidingArguments(sandbox),
        "--bind", directory, directory, "--proc", "/proc", "--dev", "/dev",
        // systemd-run needs the manager's address; the check gets only its own environment.
        ...(sandbox.scope ? ["--clearenv", ...Object.entries(checkEnv).flatMap(([name, value]) => ["--setenv", name, value])] : []),
        "--chdir", directory, "--", ...checkCommand,
      ] : checkCommand,
      directory: containment.available ? "/" : directory, input: "none",
      env: containment.available && sandbox.scope ? { ...checkEnv, ...managerEnvironment() } : checkEnv,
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
    const status = STATUS_MARKER.exec(output);
    if (status && status[2] && status[3]) {
      output = output.replace(status[0], "");
      STATUS_MARKER.lastIndex = 0;
      if (status[2] === "signal") return { kind: "killed", signal: status[3], output };
      return { kind: "unstartable", reason: `the check command could not start: ${status[3]}` };
    }
    if (code === 1 && output.startsWith("bwrap: execvp ")) {
      return { kind: "unstartable", reason: output.trim() };
    }
    if (code === null) return { kind: "killed", signal: killedBy ?? "an unknown signal", output };
    const killedSignal = Object.entries(osConstants.signals).find(([, number]) => number + 128 === code)?.[0];
    if (killedSignal) return { kind: "killed", signal: killedSignal, output };
    return { kind: "exited", exitCode: code, output };
  };
}
