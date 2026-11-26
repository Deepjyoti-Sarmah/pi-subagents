// The one place where a process is started, and where the ways in which that goes wrong are known.
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import type { Exit, ProcessStart, StartProcess } from "../../ports/start-process.ts";

const DRAIN_MS = 500;

type Options = Parameters<StartProcess>[0];

export const startProcess: StartProcess = (options) => {
  const outcome = Promise.withResolvers<ProcessStart>();
  const unstartable = (error: unknown) => outcome.resolve({ kind: "unstartable", reason: String(error) });
  let child: ChildProcess;
  try {
    child = spawnChild(options);
  } catch (error) {
    unstartable(error); // some errors are thrown (E2BIG, ENOTDIR, a NUL), others emitted
    return outcome.promise;
  }
  // First of all: an error that nothing listens to ends the supervisor. After the start it is a failed kill, and the
  // exit decides.
  child.on("error", unstartable);
  const exited = Promise.withResolvers<Exit>();
  const ended = Promise.withResolvers<Exit>();
  // Without descriptors to spare (EMFILE, ENFILE) node leaves the streams out, whatever its types say.
  child.stdin?.on("error", () => {}); // EPIPE: the exit decides
  child.stdout?.on("data", (data: Buffer) => options.onOutput(data));
  child.stderr?.on("data", (data: Buffer) => options.onErrors(data));
  child.once("exit", (code, signal) => {
    exited.resolve({ code, signal });
    // `close` waits for every pipe, and a descendant may hold any of them open.
    const drain = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, DRAIN_MS);
    child.once("close", () => {
      clearTimeout(drain);
      ended.resolve({ code, signal });
    });
  });
  child.once("spawn", () => {
    const { pid } = child;
    if (pid === undefined) return unstartable("it has no pid");
    outcome.resolve({
      kind: "started",
      process: {
        pid,
        exited: exited.promise,
        ended: ended.promise,
        write: (text) => void child.stdin?.write(text),
        endInput: () => void child.stdin?.end(),
        kill: () => options.group === "own" ? killGroup(pid) : void child.kill("SIGKILL"),
      },
    });
  });
  return outcome.promise;
};

function spawnChild({ command: [file, ...args], directory, env, input, group, rootDirectoryFd }: Options): ChildProcess {
  if (!file) throw new Error("the command is empty");
  // Node's own words for this quote the value, and the environment must not be told.
  if ([...args, ...Object.entries(env).flat()].some((text) => text.includes("\0"))) throw new Error("an argument or a variable has a NUL");
  const stdio: StdioOptions = rootDirectoryFd === undefined
    ? [input === "pipe" ? "pipe" : "ignore", "pipe", "pipe"]
    : [input === "pipe" ? "pipe" : "ignore", "pipe", "pipe", rootDirectoryFd];
  return spawn(file, args, { cwd: directory, env, detached: group === "own", stdio });
}

function killGroup(leader: number): void {
  try { process.kill(-leader, "SIGKILL"); } catch { /* the group is already empty */ }
}
