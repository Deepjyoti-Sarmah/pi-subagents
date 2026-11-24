import type { StartProcess } from "../../ports/start-process.ts";

type Command = readonly [string, ...string[]];

export interface Tools {
  /** Runs a program to its end and returns its exit code, or kills it and rejects. It is gone either way. */
  run(command: Command, signal: AbortSignal): Promise<{ code: number; stderr: string }>;
  /** As `run`, and rejects if the program fails. */
  mustRun(command: Command, signal: AbortSignal): Promise<void>;
}

export function createTools(startProcess: StartProcess, env: Readonly<Record<string, string>>): Tools {
  async function run(command: Command, signal: AbortSignal): Promise<{ code: number; stderr: string }> {
    signal.throwIfAborted();
    let stderr = "";
    const decoder = new TextDecoder();
    const start = await startProcess({
      command, directory: "/", env, input: "none", group: "ours",
      onOutput: () => {},
      onErrors: (data) => { stderr = (stderr + decoder.decode(data, { stream: true })).slice(0, 2000); },
    });
    if (start.kind === "unstartable") throw new Error(start.reason);
    const { process: running } = start;
    const kill = () => running.kill();
    signal.addEventListener("abort", kill, { once: true });
    if (signal.aborted) kill();
    const { code } = await running.ended;
    signal.removeEventListener("abort", kill);
    signal.throwIfAborted();
    if (code === null) throw new Error(`${command[0]} was killed`);
    return { code, stderr };
  }
  return {
    run,
    async mustRun(command, signal) {
      const { code, stderr } = await run(command, signal);
      if (code !== 0) throw new Error(`${command[0]} failed (exit ${code}): ${stderr.trim()}`);
    },
  };
}
