// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createHash } from "node:crypto";
import type { PromptOutcome, StartOutcome } from "../../ports/child-process.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { emptyLoopHistory, observeTool } from "../../core/loops.ts";
import { createRecordReader } from "./read-records.ts";
import {
  AgentSettled, AssistantMessageEnded, CommandRefused, FinishAccepted, MessageUpdate,
  ToolExecutionStart, ToolExecutionUpdate, FinishToolCall,
} from "../../schema/rpc.ts";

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
  onActivity(): void;
  onProgress(): void;
  onLoopStop(reason: string): void;
  requestLimit?: number;
}): Promise<StartOutcome> {
  let gone = false;
  let kill = () => {};
  let abort = () => {};
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let reportRequestEnded: (hasClaim: boolean) => void = () => {};
  let progress = nothingYet();
  const startedCalls = new Map<string, { tool: string; args: unknown }>();
  const results = new Map<string, { result: unknown; isError: boolean }>();
  const observations = new Map<string, { tool: string; args: unknown; result: unknown; isError: boolean }>();
  let loopHistory = emptyLoopHistory;
  let loopStopped = false;
  let steer = (_message: string) => {};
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
    if (Value.Check(MessageUpdate, record)) {
      options.onActivity();
    } else if (Value.Check(ToolExecutionStart, record)) {
      options.onActivity();
      startedCalls.set(record.toolCallId, { tool: record.toolName, args: record.args });
      if (startedCalls.size > 64) {
        const oldest = startedCalls.keys().next().value;
        if (oldest !== undefined) startedCalls.delete(oldest);
      }
    } else if (Value.Check(ToolExecutionUpdate, record)) {
      options.onActivity();
    } else if (isToolExecutionEnd(record)) {
      options.onActivity();
      const call = startedCalls.get(record.toolCallId);
      startedCalls.delete(record.toolCallId);
      if (call && call.tool === record.toolName) {
        const result = { result: record.result, isError: record.isError };
        results.set(record.toolCallId, result);
        observations.set(record.toolCallId, { ...call, ...result });
        if (observations.size > 64) {
          const oldest = observations.keys().next().value;
          if (oldest !== undefined) observations.delete(oldest);
        }
        if (results.size > 64) {
          const oldest = results.keys().next().value;
          if (oldest !== undefined) results.delete(oldest);
        }
      }
    } else if (Value.Check(FinishAccepted, record)) {
      options.onActivity();
      const claim = record.result.details;
      progress.claim = Value.Check(Claim, claim) ? claim : null;
      if (progress.claim !== null) {
        for (const part of record.message.content ?? []) {
          if (!isToolCall(part)) continue;
          const observation = observations.get(part.id);
          if (observation && observation.tool === part.name) recordObservation(observation.tool, observation.args, observation.result, observation.isError);
          startedCalls.delete(part.id);
          results.delete(part.id);
          observations.delete(part.id);
        }
      }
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

  function recordObservation(tool: string, args: unknown, result: unknown, isError: boolean): void {
    const key = createHash("sha256").update(canonical([tool, args, result, isError])).digest("hex");
    const decision = observeTool(loopHistory, key, !isError && (tool === "write" || tool === "edit"));
    loopHistory = decision.history;
    if (decision.progress) options.onProgress();
    if (decision.warning !== null) {
      steer(`The supervisor detected ${decision.warning} identical tool calls. Choose a different action that makes progress.`);
    }
    if (decision.stop !== null && !loopStopped) {
      loopStopped = true;
      abort();
      options.onLoopStop(decision.stop === "repeat"
        ? "the child repeated the same completed tool call eight times"
        : "the child entered an A-B-A-B tool-call cycle");
    }
  }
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
  steer = (message) => pi.write(JSON.stringify({ type: "prompt", message, streamingBehavior: "steer" }) + "\n");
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

function canonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && isRecord(value)) {
    return `{${Object.keys(value).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return "null";
}


function isRecord(value: object): value is Record<string, unknown> {
  return !Array.isArray(value);
}

function isToolExecutionEnd(value: unknown): value is { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "tool_execution_end"
    && "toolCallId" in value && typeof value.toolCallId === "string"
    && "toolName" in value && typeof value.toolName === "string"
    && "result" in value && "isError" in value && typeof value.isError === "boolean";
}

function isToolCall(value: unknown): value is { id: string; name: string } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "toolCall"
    && "id" in value && typeof value.id === "string" && "name" in value && typeof value.name === "string";
}
