// One pi RPC process. Everything it sends is untrusted input; everything about its lifetime lives here.
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { parseClaim } from "./claim.ts";
import type { Claim } from "./types.ts";

/** How one prompt ended, at `agent_settled`. */
export interface Settled {
  /** The last finish the child's extension accepted, if any. */
  claim: Claim | null;
  /** Of the last assistant message. pi's exit code says nothing about success. */
  stopReason: string | null;
  errorMessage: string | null;
}

export interface ChildConnection {
  readonly pid: number;
  /** Rejects with ChildDied if the process ends first, or ChildRefused if pi rejects the prompt. */
  prompt(message: string): Promise<Settled>;
  /** Ends the process: stdin EOF, then SIGKILL. Resolves once it is gone. */
  stop(): Promise<void>;
}

export class ChildDied extends Error {}
export class ChildRefused extends Error {}

const STOP_GRACE_MS = 1500;
const STDERR_TAIL = 2000;

export async function startChild(options: {
  command: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
}): Promise<ChildConnection> {
  const [file, ...args] = options.command;
  if (file === undefined) throw new Error("empty pi command");
  const child = spawn(file, args, { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("pi started without a pid");

  let pending: { resolve(s: Settled): void; reject(e: Error): void } | null = null;
  let settled: Settled = emptySettled();
  let stderr = "";
  let gone = false;

  child.on("error", () => {});
  child.stdin.on("error", () => {}); // EPIPE: the exit handler reports the death
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-STDERR_TAIL)));

  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      gone = true;
      // Let stdout drain first: the child may have settled just before it died.
      const ended = () => {
        pending?.reject(new ChildDied(`pi exited (code ${code}, signal ${signal}): ${stderr.trim().slice(-500)}`));
        pending = null;
      };
      if (child.stdout.readableEnded) ended();
      else {
        const timer = setTimeout(() => child.stdout.destroy(), 500); // a descendant may hold the pipe open
        child.stdout.once("close", () => { clearTimeout(timer); ended(); });
      }
      resolve();
    });
  });

  const onRecord = (record: Record<string, unknown>) => {
    switch (record.type) {
      case "response":
        if (record.success === false) {
          pending?.reject(new ChildRefused(`pi refused ${String(record.command)}: ${String(record.error)}`));
          pending = null;
        }
        return;
      case "tool_execution_end":
        if (record.toolName === "finish" && record.isError !== true) settled.claim = claimOf(record.result);
        return;
      case "message_end":
        if (isObject(record.message) && record.message.role === "assistant") {
          settled.stopReason = text(record.message.stopReason);
          settled.errorMessage = text(record.message.errorMessage);
        }
        return;
      case "agent_settled":
        pending?.resolve(settled);
        pending = null;
    }
  };

  // Split on LF only: U+2028 and U+2029 are legal inside JSON strings.
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  child.stdout.on("data", (d: Buffer) => {
    buffer += decoder.write(d);
    for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let record: unknown;
      try { record = JSON.parse(line); } catch { continue; }
      if (isObject(record)) onRecord(record);
    }
  });

  return {
    pid,
    prompt(message) {
      if (gone) return Promise.reject(new ChildDied("pi has exited"));
      if (pending) throw new Error("a prompt is already pending");
      settled = emptySettled();
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        child.stdin.write(JSON.stringify({ id: "prompt", type: "prompt", message }) + "\n");
      });
    },
    async stop() {
      if (gone) return;
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
      await exited;
      clearTimeout(timer);
    },
  };
}

const emptySettled = (): Settled => ({ claim: null, stopReason: null, errorMessage: null });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);

function claimOf(result: unknown): Claim | null {
  try { return parseClaim(isObject(result) ? result.details : null); } catch { return null; }
}
