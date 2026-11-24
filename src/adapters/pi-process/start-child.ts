// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { Value } from "typebox/value";
import type { PromptOutcome, StartOutcome } from "../../ports/child-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { readRecords } from "./read-records.ts";
import { AgentSettled, AssistantMessageEnded, CommandRefused, FinishAccepted } from "../../schema/rpc.ts";

type Settled = Extract<PromptOutcome, { kind: "settled" }>;

const STOP_GRACE_MS = 1500;
const DRAIN_MS = 500;
const STDERR_TAIL = 2000;

export async function startChild(options: {
  command: readonly string[];
  directory: string;
  env: Readonly<Record<string, string>>;
  identify(pid: number): Promise<ProcessIdentity>;
}): Promise<StartOutcome> {
  const [file, ...args] = options.command;
  if (!file) return { kind: "unstartable", reason: "the pi command is empty" };
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(file, args, { cwd: options.directory, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    return { kind: "unstartable", reason: String(error) }; // some errors are thrown (E2BIG, ENOTDIR), others emitted
  }
  const exit = Promise.withResolvers<void>();
  let gone = false;
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let progress = nothingYet();
  let stderr = "";
  let excess: string | null = null;
  const settlePrompt = (outcome: PromptOutcome) => {
    pending?.(outcome);
    pending = null;
  };

  child.stdin.on("error", () => {}); // EPIPE: the exit handler reports the death
  child.stderr.setEncoding("utf8").on("data", (d: string) => { stderr = (stderr + d).slice(-STDERR_TAIL); });
  readRecords(child.stdout, (record) => {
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
  }, (bytes) => {
    excess = `pi sent a record of over ${bytes} bytes`;
    child.kill("SIGKILL");
  });
  child.once("exit", (code, signal) => {
    gone = true;
    exit.resolve();
    const reason = () => excess ?? `pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}`;
    // Read what it wrote first: it may have settled just before it died. A descendant may hold the pipe open.
    const drain = setTimeout(() => child.stdout.destroy(), DRAIN_MS);
    child.once("close", () => {
      clearTimeout(drain);
      settlePrompt({ kind: "died", reason: reason() });
    });
  });

  try {
    await once(child, "spawn");
  } catch (error) {
    return { kind: "unstartable", reason: String(error) };
  }
  child.on("error", () => {}); // a failed kill; the exit handler still decides
  if (child.pid === undefined) return { kind: "unstartable", reason: "pi started without a pid" };
  const identity = await options.identify(child.pid);

  return {
    kind: "started",
    child: {
      identity,
      prompt(message) {
        if (gone) return Promise.resolve({ kind: "died", reason: excess ?? `pi exited: ${stderr.trim().slice(-500)}` });
        const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
        progress = nothingYet();
        pending = resolve;
        child.stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message }) + "\n");
        return promise;
      },
      async stop() {
        if (gone) return;
        child.stdin.end();
        const timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
        await exit.promise;
        clearTimeout(timer);
      },
    },
  };
}

const nothingYet = (): Settled => ({ kind: "settled", claim: null, stopReason: null, errorMessage: null });
