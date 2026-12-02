import path from "node:path";
import type { AgentType } from "../../schema/assignment.ts";

const EXTENSION = path.join(import.meta.dirname, "../../child/extension.ts");

const INSTRUCTIONS = `You are a subagent with one assignment. While work remains, every turn must include a tool call. Never end on a plan, a promise or a question. When the work is complete, call finish with status=done. Only if truly blocked (contradictory requirements, missing access), call finish with status=blocked, what you tried and the exact blocker. Do not report done for work you have not verified. You cannot run code: verify by reading back what you wrote and checking it against the assignment. That you cannot run code is not a blocker; the supervisor runs any checks after you finish.`;

/** Holds nothing of the assignment, which other users could read in argv: the extension puts it in the system prompt. */
export function buildPiCommand(pi: readonly string[], agent: AgentType): string[] {
  return [
    ...pi,
    "--mode", "rpc", "--no-session",
    "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-approve", "--no-mcp",
    "--model", agent.model,
    "--tools", [...agent.tools, "finish"].join(","),
    "--extension", EXTENSION,
    "--append-system-prompt", INSTRUCTIONS,
  ];
}
