// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { Value } from "typebox/value";
import { createHash } from "node:crypto";
import type { PromptOutcome, StartOutcome } from "../../ports/child-process.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { createRecordReader } from "./read-records.ts";
import {
  AgentSettled, AssistantMessageEnded, CommandRefused, FinishAccepted, MessageUpdate,
  ToolExecutionEnd, ToolExecutionStart, ToolExecutionUpdate,
} from "../../schema/rpc.ts";

type Settled = Extract<PromptOutcome, { kind: "settled" }>;

const STOP_GRACE_MS = 1500;
const STDERR_TAIL = 2000;

export async function startChild(options: {
  command: readonly string[];
  directory: string;
  env: Readonly<Record<string, string>>;
  identify(pid: number): Promise<ProcessIdentity>;
  startProcess: StartProcess;
  onActivity(): void;
  onProgress(): void;
}): Promise<StartOutcome> {
  let gone = false;
  let kill = () => {};
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let progress = nothingYet();
  const startedCalls = new Map<string, { tool: string; args: unknown }>();
  const recentObservations: string[] = [];
  const observationIds = new Set<string>();
  let stderr = "";
  let excess: string | null = null;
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
    } else if (Value.Check(FinishAccepted, record)) {
      options.onActivity();
      const claim = record.result.details;
      progress.claim = Value.Check(Claim, claim) ? claim : null;
    } else if (Value.Check(ToolExecutionEnd, record)) {
      options.onActivity();
      const call = startedCalls.get(record.toolCallId);
      startedCalls.delete(record.toolCallId);
      if (call && call.tool === record.toolName) recordObservation(call.tool, call.args, [record.result, record.isError]);
    } else if (Value.Check(AssistantMessageEnded, record)) {
      progress.stopReason = record.message.stopReason;
      progress.errorMessage = record.message.errorMessage ?? null;
    } else if (Value.Check(CommandRefused, record)) {
      settlePrompt({ kind: "refused", reason: `pi refused the prompt: ${record.error ?? "no reason given"}` });
    } else if (Value.Check(AgentSettled, record)) {
      settlePrompt(progress);
    }
  };

  function recordObservation(tool: string, args: unknown, result: unknown): void {
    const id = createHash("sha256").update(canonical([tool, args, result])).digest("hex");
    if (observationIds.has(id)) return;
    observationIds.add(id);
    recentObservations.push(id);
    if (recentObservations.length > 64) {
      const expired = recentObservations.shift();
      if (expired !== undefined) observationIds.delete(expired);
    }
    options.onProgress();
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
  void pi.exited.then(() => { gone = true; });
  // Only once what it wrote was read: it may have settled just before it died.
  void pi.ended.then(({ code, signal }) =>
    settlePrompt({ kind: "died", reason: excess ?? `pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}` }));
  const identity = await options.identify(pi.pid);

  return {
    kind: "started",
    child: {
      identity,
      prompt(message) {
        if (gone) return Promise.resolve({ kind: "died", reason: excess ?? `pi exited: ${stderr.trim().slice(-500)}` });
        const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
        progress = nothingYet();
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
