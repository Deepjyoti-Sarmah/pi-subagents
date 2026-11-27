// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PromptOutcome, StartOutcome } from "../../ports/child-process.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { createRecordReader } from "./read-records.ts";
import { AgentSettled, AssistantMessageEnded, CommandRefused, FinishAccepted, FinishToolCall } from "../../schema/rpc.ts";

type Settled = Extract<PromptOutcome, { kind: "settled" }>;

const STOP_GRACE_MS = 1500;
const STDERR_TAIL = 2000;
const MalformedToolCall = Type.Object({ type: Type.Literal("toolCall"), argumentsError: Type.String() });

export async function startChild(options: {
  command: readonly string[];
  directory: string;
  env: Readonly<Record<string, string>>;
  identify(pid: number): Promise<ProcessIdentity>;
  startProcess: StartProcess;
  requestLimit?: number;
}): Promise<StartOutcome> {
  let gone = false;
  let kill = () => {};
  let abort = () => {};
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let reportRequestEnded: (hasClaim: boolean) => void = () => {};
  let progress = nothingYet();
  let stderr = "";
  let excess: string | null = null;
  let requests = 0;
  let malformedArgumentsInARow = 0;
  let pendingHardLimitRequest = false;
  const settlePrompt = (outcome: PromptOutcome) => {
    pending?.(outcome);
    pending = null;
  };
  const onRecord = (record: unknown) => {
    if (Value.Check(FinishAccepted, record)) {
      const claim = record.result.details;
      progress.claim = Value.Check(Claim, claim) ? claim : null;
      if (progress.claim !== null) abort();
      if (pendingHardLimitRequest) {
        reportRequestEnded(progress.claim !== null);
        pendingHardLimitRequest = false;
      }
    } else if (Value.Check(AssistantMessageEnded, record)) {
      requests += 1;
      progress.stopReason = record.message.stopReason;
      progress.errorMessage = record.message.errorMessage ?? null;
      if (progress.claim !== null) {
        reportRequestEnded(true);
        abort();
        return;
      }
      const validFinish = (record.message.content ?? []).some((part) => Value.Check(FinishToolCall, part));
      const atHardLimit = options.requestLimit !== undefined && requests === options.requestLimit;
      const pastHardLimit = options.requestLimit !== undefined && requests > options.requestLimit;
      if (pastHardLimit) {
        if (pendingHardLimitRequest) {
          reportRequestEnded(false);
          pendingHardLimitRequest = false;
        } else {
          reportRequestEnded(false);
        }
        kill();
        return;
      }
      if (atHardLimit && validFinish && progress.claim === null) pendingHardLimitRequest = true;
      else reportRequestEnded(progress.claim !== null);
      if (atHardLimit && !validFinish && progress.claim === null) {
        kill();
        return;
      }
      const malformedCount = (record.message.content ?? []).filter((part) => Value.Check(MalformedToolCall, part)).length;
      malformedArgumentsInARow = malformedCount === 0 ? 0 : malformedArgumentsInARow + malformedCount;
      if (malformedArgumentsInARow >= 3) {
        progress.stopReason = "error";
        progress.errorMessage = "three consecutive malformed tool arguments";
        settlePrompt(progress);
        kill();
        return;
      }
    } else if (Value.Check(CommandRefused, record)) {
      settlePrompt({ kind: "refused", reason: `pi refused the prompt: ${record.error ?? "no reason given"}` });
    } else if (Value.Check(AgentSettled, record)) {
      if (pendingHardLimitRequest) {
        reportRequestEnded(progress.claim !== null);
        pendingHardLimitRequest = false;
      }
      settlePrompt(progress);
    }
  };
  const decoder = new TextDecoder();
  const start = await options.startProcess({
    command: options.command, directory: options.directory, env: options.env, input: "pipe", group: "ours",
    onOutput: createRecordReader(onRecord, (bytes) => {
      excess = `pi sent a record of over ${bytes} bytes`;
      kill();
    }),
    onErrors: (data) => { stderr = (stderr + decoder.decode(data, { stream: true })).slice(-STDERR_TAIL); },
  });
  if (start.kind === "unstartable") return start;
  const { process: pi } = start;
  kill = () => pi.kill();
  abort = () => pi.write(JSON.stringify({ id: "finish-abort", type: "abort" }) + "\n");
  void pi.exited.then(() => { gone = true; });
  // Only once what it wrote was read: it may have settled just before it died.
  void pi.ended.then(({ code, signal }) =>
    settlePrompt({ kind: "died", reason: excess ?? `pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}` }));
  const identity = await options.identify(pi.pid);

  return {
    kind: "started",
    child: {
      identity,
      prompt(message, requestEnded) {
        if (gone) return Promise.resolve({ kind: "died", reason: excess ?? `pi exited: ${stderr.trim().slice(-500)}` });
        const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
        progress = nothingYet();
        pendingHardLimitRequest = false;
        reportRequestEnded = requestEnded;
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
