// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createHash } from "node:crypto";
import type { PromptOutcome, StartOutcome, ToolCall } from "../../ports/child-process.ts";
import type { ChildActivity } from "../../ports/child-process.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { Claim } from "../../schema/claim.ts";
import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { addUsage, type Usage } from "../../schema/usage.ts";
import { canonical, emptyLoopHistory, observeTool } from "../../schema/tool-loops.ts";
import { createRecordReader } from "./read-records.ts";
import {
  AgentSettled, AssistantMessageEnded, AssistantMessageUpdate, CommandRefused,
  CompactionEnded, FinishAccepted, FinishToolCall, ToolExecutionEnded, ToolExecutionStarted, ToolExecutionUpdate,
} from "../../schema/rpc.ts";
import { CHILD_CONFIG_ENV, PrivateFile } from "../../schema/child-config.ts";

type Settled = Extract<PromptOutcome, { kind: "settled" }>;

const STOP_GRACE_MS = 1500;
const STDERR_TAIL = 2000;
const STAGE_PRIVATE_CONFIG = [
  'const fs = require("node:fs");',
  'const crypto = require("node:crypto");',
  'const [source, destination, root] = process.argv.slice(1);',
  'const config = JSON.parse(fs.readFileSync(source, "utf8"));',
  'config.root = root;',
  'const bytes = Buffer.from(JSON.stringify(config));',
  'fs.writeFileSync(destination, bytes, { mode: 0o600 });',
  'const file = JSON.parse(process.env.PI_SUBAGENT_CHILD);',
  'file.bytes = bytes.length;',
  'file.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");',
  'process.stdout.write(JSON.stringify(file));',
].join("\n");
const CHILD_SETUP = 'if [ -e "$1" ]; then PI_SUBAGENT_CHILD=$(node -e "$4" "$1" "$2" "$3") || exit 1; export PI_SUBAGENT_CHILD; fi; cd "$3" || exit 1; shift 4; exec /usr/bin/env -u PWD -u OLDPWD -u SHLVL "$@"';
const MalformedToolCall = Type.Object({ type: Type.Literal("toolCall"), argumentsError: Type.String() });

export async function startChild(options: {
  command: readonly string[];
  directory: string;
  rootDirectoryFd?: number;
  env: Readonly<Record<string, string>>;
  containment: { path: string; available: boolean };
  identify(pid: number): Promise<ProcessIdentity>;
  rootProblem(): Promise<string | null>;
  startProcess: StartProcess;
  onActivity(): void;
  onProgress(): void;
  onDenial(): void;
  onToolCall(call: ToolCall): void;
  onLoopStop(reason: string): void;
}): Promise<StartOutcome> {
  let gone = false;
  let kill = () => {};
  let abort = () => {};
  let pending: ((outcome: PromptOutcome) => void) | null = null;
  let reportRequestEnded: (hasClaim: boolean) => boolean = () => false;
  let progress = nothingYet();
  let onActivity: (activity: ChildActivity) => void = () => {};
  const afterExit = Promise.withResolvers<PromptOutcome>();
  const startedCalls = new Map<string, { tool: string; args: unknown }>();
  let loopHistory = emptyLoopHistory;
  let loopStopped = false;
  let stderr = "";
  let excess: string | null = null;
  let malformedArgumentsInARow = 0;
  let childUsage: Usage | undefined;
  const settlePrompt = (outcome: PromptOutcome) => {
    pending?.(outcome);
    pending = null;
  };
  const onRecord = (record: unknown) => {
    if (Value.Check(AssistantMessageUpdate, record)) onActivity("activity");
    if (Value.Check(ToolExecutionStarted, record)) {
      onActivity({ type: "tool_started", toolCallId: record.toolCallId });
      options.onActivity();
      startedCalls.set(record.toolCallId, { tool: record.toolName, args: record.args });
      if (startedCalls.size > 64) {
        const oldest = startedCalls.keys().next().value;
        if (oldest !== undefined) startedCalls.delete(oldest);
      }
    }
    if (Value.Check(ToolExecutionUpdate, record)) options.onActivity();
    if (Value.Check(ToolExecutionEnded, record)) {
      onActivity({ type: "tool_finished", toolCallId: record.toolCallId });
      // A call that failed may have been denied, and a denied path is never logged.
      options.onToolCall({ tool: record.toolName });
      if (record.toolName !== "finish") {
        options.onActivity();
        const call = startedCalls.get(record.toolCallId);
        startedCalls.delete(record.toolCallId);
        if (call && call.tool === record.toolName) recordObservation(call.tool, call.args, [record.result, record.isError], record.isError);
      }
    }
    if (Value.Check(CompactionEnded, record) && !record.aborted && record.errorMessage) {
      progress.stopReason = "error";
      progress.errorMessage = record.errorMessage;
    }
    if (Value.Check(FinishAccepted, record)) {
      options.onActivity();
      const claim = record.result.details;
      progress.claim = Value.Check(Claim, claim) ? claim : null;
      if (progress.claim !== null) abort();
    } else if (Value.Check(AssistantMessageEnded, record)) {
      if (record.message.usage !== undefined) childUsage = addUsage(childUsage, record.message.usage);
      if (childUsage !== undefined) progress.usage = structuredClone(childUsage);
      progress.stopReason = record.message.stopReason;
      progress.errorMessage = record.message.errorMessage ?? null;
      if (progress.claim !== null) {
        reportRequestEnded(true);
        abort();
        return;
      }
      const validFinish = (record.message.content ?? []).some((part) => Value.Check(FinishToolCall, part));
      // The supervisor's verdict is synchronous so no further request reaches the provider.
      if (reportRequestEnded(progress.claim !== null || validFinish)) {
        kill();
        return;
      }
      const malformedCount = (record.message.content ?? []).filter((part) => Value.Check(MalformedToolCall, part)).length;
      malformedArgumentsInARow = malformedCount === 0 ? 0 : malformedArgumentsInARow + malformedCount;
      if (malformedCount > 0) progress.retries = (progress.retries ?? 0) + malformedCount;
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
      settlePrompt(progress);
    }
  };

  function recordObservation(tool: string, args: unknown, result: unknown, isError: boolean): void {
    if (isError) options.onDenial();
    const key = createHash("sha256").update(canonical([tool, args, result, isError])).digest("hex");
    const decision = observeTool(loopHistory, key, !isError && (tool === "write" || tool === "edit"));
    loopHistory = decision.history;
    if (decision.progress) options.onProgress();
    // The repeat-3/5 warning is steered by the child extension: pi takes steering in-process before the next
    // request, and anything written to its stdin after tool_execution_end arrives too late.
    if (decision.stop !== null && !loopStopped) {
      loopStopped = true;
      abort();
      kill();
      options.onLoopStop(decision.stop === "repeat"
        ? "the child repeated the same completed tool call eight times"
        : "the child entered an A-B-A-B tool-call cycle");
    }
  }
  const decoder = new TextDecoder();
  const privatePath = privateFilePath(options.env);
  const privateMount = privatePath === null ? null : {
    file: privatePath,
    directory: path.dirname(privatePath),
    regular: isRegularFile(privatePath),
  };
  const privateSource = path.join(`/run/pi-subagent-${randomUUID()}`, "source");
  const sandboxRoot = path.join(path.dirname(privateSource), "workspace");
  const command = options.containment.available
    ? [
        options.containment.path, "--unshare-pid", "--as-pid-1", "--die-with-parent", "--ro-bind", "/", "/",
        "--unsetenv", "PWD",
        ...(options.env.PI_CODING_AGENT_DIR
          ? ["--bind", options.env.PI_CODING_AGENT_DIR, options.env.PI_CODING_AGENT_DIR,
              ...linkedAuthFolder(options.env.PI_CODING_AGENT_DIR)]
          : []),
        ...(options.env.TMPDIR ? ["--tmpfs", options.env.TMPDIR] : []),
        "--tmpfs", "/run",
        // The tmpfs hides a resolver config that /etc/resolv.conf links into /run (systemd-resolved), which breaks provider lookups.
        ...resolverUnderRun(),
        "--dir", path.dirname(privateSource),
        "--bind-fd", "3", sandboxRoot,
        ...(privateMount
          ? [
              ...(privateMount.regular ? ["--ro-bind", privateMount.file, privateSource] : []),
              "--tmpfs", privateMount.directory,
            ]
          : []),
        "--proc", "/proc", "--dev", "/dev", "--chdir", sandboxRoot, "--",
        "/bin/sh", "-c", CHILD_SETUP, "pi-containment", privateSource,
        privateMount?.file ?? path.join(path.dirname(privateSource), "assignment"),
        sandboxRoot, STAGE_PRIVATE_CONFIG, ...options.command,
      ]
    : options.command;
  const start = await options.startProcess({
    command,
    directory: "/", env: options.env, input: "pipe", group: "ours",
    ...(options.containment.available ? { rootDirectoryFd: options.rootDirectoryFd } : {}),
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
  void pi.ended.then(async ({ code, signal }) => {
    if (options.containment.available && stderr.trimStart().startsWith("bwrap:")) {
      const rootProblem = await options.rootProblem();
      if (rootProblem !== null) {
        const outcome: PromptOutcome = { kind: "root_changed", reason: rootProblem };
        settlePrompt(outcome);
        afterExit.resolve(outcome);
        return;
      }
    }
    const bwrapCouldNotExecute = code === 1 && stderr.includes("bwrap: execvp");
    const shellCouldNotExecute = (code === 126 || code === 127)
      && /(not found|not a directory|permission denied|no such file or directory)/i.test(stderr);
    if (options.containment.available && (bwrapCouldNotExecute || shellCouldNotExecute)) {
      const reason = code === 126 ? "the child could not start: ENOTDIR or EACCES" : "the child could not start: ENOENT";
      const outcome: PromptOutcome = { kind: "refused", reason };
      settlePrompt(outcome);
      afterExit.resolve(outcome);
      return;
    }
    const outcome: PromptOutcome = { kind: "died", reason: excess ?? `pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}` };
    settlePrompt(outcome);
    afterExit.resolve(outcome);
  });
  const identity = await options.identify(pi.pid);

  return {
    kind: "started",
    child: {
      identity,
      prompt(message, activity, requestEnded) {
        if (gone) return afterExit.promise;
        const { promise, resolve } = Promise.withResolvers<PromptOutcome>();
        progress = nothingYet();
        onActivity = activity;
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

function privateFilePath(env: Readonly<Record<string, string>>): string | null {
  try {
    const value: unknown = JSON.parse(env[CHILD_CONFIG_ENV] ?? "null");
    return Value.Check(PrivateFile, value) ? value.file : null;
  } catch {
    return null;
  }
}

/** pi locks auth.json beside its real path, so a linked auth.json needs its folder writable too. */
function linkedAuthFolder(agentDir: string): string[] {
  const link = path.join(agentDir, "auth.json");
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return [];
    const folder = path.dirname(fs.realpathSync(link));
    return ["--bind", folder, folder];
  } catch {
    return [];
  }
}

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

const nothingYet = (): Settled => ({ kind: "settled", claim: null, stopReason: null, errorMessage: null, retries: 0 });

function isToolExecutionEnd(value: unknown): value is { type: "tool_execution_end"; toolCallId: string; toolName: string; result: unknown; isError: boolean } {
  return typeof value === "object" && value !== null && "type" in value && value.type === "tool_execution_end"
    && "toolCallId" in value && typeof value.toolCallId === "string"
    && "toolName" in value && typeof value.toolName === "string"
    && "result" in value && "isError" in value && typeof value.isError === "boolean";
}



/** Read-only binds that keep /etc/resolv.conf resolvable once /run is replaced by a tmpfs. */
function resolverUnderRun(): string[] {
  let target: string;
  try { target = fs.realpathSync("/etc/resolv.conf"); } catch { return []; }
  if (!target.startsWith("/run/")) return [];
  const directory = path.dirname(target);
  return ["--ro-bind-try", directory, directory];
}
