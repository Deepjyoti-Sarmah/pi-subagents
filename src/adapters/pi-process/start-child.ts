// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { Value } from "typebox/value";
import type { PromptOutcome, StartOutcome } from "../../ports/child-process.ts";
import type { ChildActivity } from "../../ports/child-process.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { createRecordReader } from "./read-records.ts";
import {
  AgentSettled, AssistantMessageEnded, AssistantMessageUpdate, CommandRefused,
  FinishAccepted, ToolExecutionEnded, ToolExecutionStarted,
} from "../../schema/rpc.ts";

type Settled = Extract<PromptOutcome, { kind: "settled" }>;

const STOP_GRACE_MS = 1500;
const STDERR_TAIL = 2000;

export async function startChild(options: {
  command: readonly string[];
  directory: string;
  env: Readonly<Record<string, string>>;
  containment: { path: string; available: boolean };
  identify(pid: number): Promise<ProcessIdentity>;
  startProcess: StartProcess;
}): Promise<StartOutcome> {
  let gone = false;
  let kill = () => {};
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let progress = nothingYet();
  let onActivity: (activity: ChildActivity) => void = () => {};
  let startupFailure: string | null = null;
  let stderr = "";
  let excess: string | null = null;
  const settlePrompt = (outcome: PromptOutcome) => {
    pending?.(outcome);
    pending = null;
  };
  const onRecord = (record: unknown) => {
    if (Value.Check(AssistantMessageUpdate, record)) onActivity("activity");
    if (Value.Check(ToolExecutionStarted, record)) onActivity("tool_started");
    if (Value.Check(ToolExecutionEnded, record)) onActivity("tool_finished");
    if (Value.Check(FinishAccepted, record)) {
      const claim = record.result.details;
      progress.claim = Value.Check(Claim, claim) ? claim : null;
    } else if (Value.Check(AssistantMessageEnded, record)) {
      progress.stopReason = record.message.stopReason;
      progress.errorMessage = record.message.errorMessage ?? null;
    } else if (Value.Check(CommandRefused, record)) {
      settlePrompt({ kind: "refused", reason: `pi refused the prompt: ${record.error ?? "no reason given"}` });
    } else if (Value.Check(AgentSettled, record)) {
      settlePrompt(progress);
    }
  };
  const decoder = new TextDecoder();
  const command = options.containment.available
    ? [
        options.containment.path, "--unshare-pid", "--as-pid-1", "--die-with-parent", "--ro-bind", "/", "/",
        ...(options.env.PI_CODING_AGENT_DIR
          ? ["--bind", options.env.PI_CODING_AGENT_DIR, options.env.PI_CODING_AGENT_DIR]
          : []),
        "--bind", options.directory, options.directory, "--proc", "/proc", "--dev", "/dev",
        "--chdir", options.directory, "--", ...options.command,
      ]
    : options.command;
  const start = await options.startProcess({
    command,
    directory: "/", env: options.env, input: "pipe", group: "ours",
    onOutput: createRecordReader(onRecord, (bytes) => {
      excess = `pi sent a record of over ${bytes} bytes`;
      kill();
    }),
    onErrors: (data) => { stderr = (stderr + decoder.decode(data, { stream: true })).slice(-STDERR_TAIL); },
  });
  if (start.kind === "unstartable") return start;
  const { process: pi } = start;
  kill = () => pi.kill();
  void pi.exited.then(() => { gone = true; });
  // Only once what it wrote was read: it may have settled just before it died.
  void pi.ended.then(({ code, signal }) => {
    const bwrapCouldNotExecute = code === 1 && stderr.includes("bwrap: execvp") && stderr.includes("No such file or directory");
    const shellCouldNotExecute = code === 127 && stderr.includes("not found");
    if (options.containment.available && (bwrapCouldNotExecute || shellCouldNotExecute)) {
      startupFailure = "the child could not start: ENOENT";
      settlePrompt({ kind: "refused", reason: startupFailure });
      return;
    }
    settlePrompt({ kind: "died", reason: excess ?? `pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}` });
  });
  const identity = await options.identify(pi.pid);

  return {
    kind: "started",
    child: {
      identity,
      prompt(message, activity) {
        if (gone) return Promise.resolve(startupFailure
          ? { kind: "refused", reason: startupFailure }
          : { kind: "died", reason: excess ?? `pi exited: ${stderr.trim().slice(-500)}` });
        const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
        progress = nothingYet();
        onActivity = activity;
        pending = resolve;
        pi.write(JSON.stringify({ id: "prompt", type: "prompt", message }) + "\n");
        return promise;
      },
      async stop() {
        if (gone) return;
        pi.endInput();
        const timer = setTimeout(kill, STOP_GRACE_MS);
        await pi.exited;
        clearTimeout(timer);
      },
    },
  };
}

const nothingYet = (): Settled => ({ kind: "settled", claim: null, stopReason: null, errorMessage: null });
