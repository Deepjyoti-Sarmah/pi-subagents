import { spawn } from "node:child_process";
import { once } from "node:events";

export type Env = Readonly<Record<string, string>>;

/** Runs a program to its end and returns its exit code, or kills it and rejects. No process is left either way. */
export async function runTool([file, ...args]: readonly [string, ...string[]], env: Env, signal: AbortSignal): Promise<{ code: number; stderr: string }> {
  signal.throwIfAborted();
  const child = spawn(file, args, { env, cwd: "/", stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr = (stderr + d).slice(0, 2000); });
  const kill = () => void child.kill("SIGKILL");
  signal.addEventListener("abort", kill, { once: true });
  try {
    await once(child, "close");
    signal.throwIfAborted();
    if (child.exitCode === null) throw new Error(`${file} was killed`);
    return { code: child.exitCode, stderr };
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

export async function mustRun(command: readonly [string, ...string[]], env: Env, signal: AbortSignal): Promise<void> {
  const { code, stderr } = await runTool(command, env, signal);
  if (code !== 0) throw new Error(`${command[0]} failed (exit ${code}): ${stderr.trim()}`);
}
