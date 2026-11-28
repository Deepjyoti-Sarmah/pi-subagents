// Loaded by pi inside the child only: the assignment, the `finish` tool and the path guard.
// The guard is a control on tool calls, not an OS boundary.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { CHILD_CONFIG_ENV, ChildConfig, PrivateFile } from "../schema/child-config.ts";
import { StablePath } from "../schema/pi-paths.ts";
import { Claim } from "../schema/claim.ts";
import { SystemError } from "../schema/system-error.ts";
import { finishRequestAt } from "../schema/request-budget.ts";
import { canonical, emptyLoopHistory, observeTool } from "../schema/tool-loops.ts";

const PathInput = Type.Object({ path: Type.Optional(Type.String()) });

/** The part of pi's extension API used here (docs/extensions.md). */
interface Pi {
  setActiveTools(names: string[]): void;
  sendMessage(message: { customType: string; content: string; display: boolean }, options: { deliverAs: "steer"; triggerTurn: boolean }): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: object;
    execute(id: string, params: unknown): Promise<{
      content: { type: "text"; text: string }[];
      details: unknown;
      terminate?: boolean;
    }>;
  }): void;
  on(event: "before_agent_start", handler: (event: { systemPromptOptions: { sections: Record<string, string> } }) => void): void;
  on(event: "message_end", handler: (event: { message: { role: string } }) => void): void;
  on(
    event: "tool_call",
    handler: (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined,
  ): void;
  on(event: "tool_execution_start", handler: (event: { toolCallId: string; toolName: string; args: unknown }) => void): void;
  on(event: "tool_execution_end", handler: (event: { toolCallId: string; toolName: string; result: unknown; isError: boolean }) => void): void;
  on(event: "tool_result", handler: (event: { toolName: string; content: Content[] }) => { content: Content[] } | undefined): void;
}

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export default function childExtension(pi: Pi): void {
  // Throwing here makes pi exit: a child without its guard, or its exact assignment, never runs.
  // Later would be too late: pi only reports what an event handler throws, and goes on.
  const config = readConfig();
  let requests = 0;
  let warned = false;
  let forcedFinish = false;

  pi.on("message_end", ({ message }) => {
    if (message.role !== "assistant" || config.requestBudget === undefined) return;
    requests += 1;
    if (!warned && requests >= config.requestBudget) {
      warned = true;
      pi.sendMessage(
        { customType: "pi-subagents-budget", content: `The supervisor's soft request budget (${config.requestBudget}) has been reached. Finish the assignment promptly.`, display: true },
        { deliverAs: "steer", triggerTurn: false },
      );
    }
    if (!forcedFinish && requests >= finishRequestAt(config.requestBudget)) {
      forcedFinish = true;
      pi.setActiveTools(["finish"]);
    }
  });

  // Steered from here, in-process: pi takes steering before the next request, which a steer sent over RPC
  // after tool_execution_end misses. The supervisor makes the same observations and decides the stop.
  const started = new Map<string, { tool: string; args: unknown }>();
  let loopHistory = emptyLoopHistory;
  pi.on("tool_execution_start", ({ toolCallId, toolName, args }) => {
    started.set(toolCallId, { tool: toolName, args });
  });
  pi.on("tool_execution_end", ({ toolCallId, toolName, result, isError }) => {
    const call = started.get(toolCallId);
    started.delete(toolCallId);
    if (!call || call.tool !== toolName) return;
    const key = createHash("sha256").update(canonical([call.tool, call.args, [result, isError], isError])).digest("hex");
    const decision = observeTool(loopHistory, key, !isError && (toolName === "write" || toolName === "edit"));
    loopHistory = decision.history;
    if (decision.warning === null) return;
    pi.sendMessage(
      { customType: "pi-subagents-repeat", content: `The supervisor detected ${decision.warning} identical tool calls. Choose a different action that makes progress.`, display: true },
      { deliverAs: "steer", triggerTurn: false },
    );
  });

  // pi renders it as <assignment>, unchanged. In the system prompt it survives compaction; measured, a user prompt does not.
  pi.on("before_agent_start", ({ systemPromptOptions }) => {
    systemPromptOptions.sections.assignment = config.task;
  });

  pi.registerTool({
    name: "finish",
    label: "Finish",
    description:
      "Submit the final result. This is the only way to end the assignment. status=done only if the work is complete; status=blocked for a concrete blocker, stating what you tried.",
    parameters: Claim,
    async execute(_id, params) {
      if (!Value.Check(Claim, params)) throw new Error("finish needs status, a summary that is not empty, and evidence");
      return { content: [{ type: "text", text: "recorded" }], details: params, terminate: true };
    },
  });

  pi.on("tool_call", ({ toolName, input }) => {
    if (toolName === "finish") return undefined;
    if (!config.tools.some((allowed) => allowed === toolName)) return blocked(`${toolName} is not allowed here`);
    if (!Value.Check(PathInput, input)) return blocked(`${toolName} needs a path`);
    const asked = input.path ?? ".";
    const real = inRoot(config.root, asked);
    if (real === null) return blocked(`${asked} is outside the assignment root`);
    if (!Value.Check(StablePath, real)) return blocked(`${asked} cannot be named to pi: it would rewrite the Unicode spaces or bytes in it`);
    // Where a path does not exist, pi reads one that is spelled alike (other quotes, spaces or accents), which was not judged.
    if (toolName === "read" && !fs.existsSync(real)) return blocked(`${asked} does not exist`);
    const relative = path.relative(config.root, real);
    if (relative.split(path.sep).includes(".git")) return blocked(".git is off limits");
    if ((toolName === "write" || toolName === "edit") && !inScope(config.scope, relative)) {
      return blocked(`${relative} is outside the scope of this assignment`);
    }
    if ((toolName === "write" || toolName === "edit") && fs.existsSync(real)) detachHardLink(real);
    input.path = real; // pi acts on exactly the path that was judged
    return undefined;
  });

  pi.on("tool_result", ({ toolName, content }) => {
    if (toolName !== "grep" && toolName !== "find") return undefined;
    const inGit = toolName === "grep" ? GREP_LINE_IN_GIT : FIND_LINE_IN_GIT;
    return { content: content.map((part) => (part.type === "text" ? { ...part, text: withoutLines(part.text, inGit) } : part)) };
  });
}

/** grep prints `path:12: text` for a match and `path-12- text` around it. Text that looks like such a path goes too. */
const GREP_LINE_IN_GIT = /^(.*\/)?\.git(\/.*)?(:\d+:|-\d+-)/;
const FIND_LINE_IN_GIT = /^(.*\/)?\.git(\/.*)?$/;

function withoutLines(text: string, unwanted: RegExp): string {
  const lines = text.split("\n");
  const kept = lines.filter((line) => !unwanted.test(line));
  if (kept.length === lines.length) return text;
  return [...kept, `[${lines.length - kept.length} lines left out: .git is off limits]`].join("\n");
}

function readConfig(): ChildConfig {
  const wanted: unknown = JSON.parse(process.env[CHILD_CONFIG_ENV] ?? "null");
  if (!Value.Check(PrivateFile, wanted)) throw new Error(`${CHILD_CONFIG_ENV} does not name a private assignment file`);
  let content: Buffer;
  try {
    content = readPrivate(wanted);
  } catch (error) {
    throw new Error(`the private assignment file cannot be trusted: ${error instanceof Error ? error.message : String(error)}`);
  }
  const config: unknown = JSON.parse(content.toString("utf8"));
  if (!Value.Check(ChildConfig, config)) throw new Error("the private assignment file is not a child configuration");
  return config;
}

/** Never follows a link, and never waits for a pipe. */
function readPrivate(wanted: PrivateFile): Buffer {
  const fd = fs.openSync(wanted.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const found = fs.fstatSync(fd);
    if (!found.isFile()) throw new Error("it is not a file");
    if (found.uid !== process.getuid?.() || (found.mode & 0o7777) !== 0o600) throw new Error("it is not private to this user");
    if (found.size !== wanted.bytes) throw new Error(`it has ${found.size} bytes instead of ${wanted.bytes}`);
    const content = fs.readFileSync(fd);
    if (createHash("sha256").update(content).digest("hex") !== wanted.sha256) throw new Error("its content was altered");
    return content;
  } finally {
    fs.closeSync(fd);
  }
}

const blocked = (reason: string) => ({ block: true, reason }) as const;

/** The real path `asked` names, symlinks resolved as far as they exist, or null if it is not in `root`. */
function inRoot(root: string, asked: string): string | null {
  const name = asked.replace(/^@/, ""); // as pi does
  if (/^~(\/|$)/.test(name) || /^file:/i.test(name)) return null; // pi would resolve these elsewhere
  let existing = path.resolve(root, name);
  let rest = "";
  for (;;) {
    try {
      const real = path.join(fs.realpathSync(existing), rest);
      return real === root || real.startsWith(root + path.sep) ? real : null;
    } catch (error) {
      // A dangling symlink would be followed by a write; only a name that is truly absent may be skipped.
      if (!Value.Check(SystemError, error) || error.code !== "ENOENT" || isLink(existing)) return null;
      rest = path.join(path.basename(existing), rest);
      existing = path.dirname(existing);
    }
  }
}

function isLink(file: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

const inScope = (scope: readonly string[], relative: string): boolean =>
  scope.some((entry) => {
    const allowed = path.normalize(entry).replace(/\/$/, "");
    return allowed === "." || relative === allowed || relative.startsWith(allowed + path.sep);
  });

/** Give the child a private inode before a pi file tool writes through a pre-existing hard link. */
function detachHardLink(file: string): void {
  const found = fs.statSync(file);
  if (!found.isFile() || found.nlink < 2) return;
  const replacement = `${file}.pi-subagents-${randomUUID()}`;
  try {
    fs.copyFileSync(file, replacement, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(replacement, found.mode & 0o7777);
    fs.renameSync(replacement, file);
  } catch (error) {
    fs.rmSync(replacement, { force: true });
    throw error;
  }
}
