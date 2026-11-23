import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { AgentType, Assignment, ToolName } from "./types.ts";

const TOOLS: Readonly<Record<ToolName, true>> = { read: true, grep: true, find: true, ls: true, write: true, edit: true };
const MAX_TIMER_MS = 2 ** 31 - 1;

export function validateAgents(agents: Readonly<Record<string, AgentType>>): void {
  for (const [name, agent] of Object.entries(agents)) {
    if (!agent.model) throw new Error(`agent type ${name} has no model`);
    for (const tool of agent.tools) {
      if (!Object.hasOwn(TOOLS, tool)) throw new Error(`agent type ${name} asks for an unknown tool: ${tool}`);
    }
  }
}

/** Returns a private copy with `root` resolved, or throws before anything has happened. */
export async function validateAssignment(given: Assignment, stateDir: string): Promise<Assignment> {
  const assignment = structuredClone(given);
  if (!assignment.task.trim()) throw new Error("the task is empty");
  const root = await realpath(assignment.root).catch((error: unknown) => {
    throw new Error(`the root ${assignment.root} cannot be used: ${String(error)}`);
  });
  if (!(await stat(root)).isDirectory()) throw new Error(`the root ${root} is not a directory`);
  if (inside(root, stateDir)) throw new Error(`the root ${root} contains the state directory, which a child must not reach`);
  for (const entry of assignment.scope ?? []) {
    if (!inside(root, path.resolve(root, entry))) throw new Error(`the scope entry ${entry} is outside the root`);
  }
  if (assignment.check) {
    if (!assignment.check.command[0]) throw new Error("the check command is empty");
    requireDuration("check.timeoutMs", assignment.check.timeoutMs);
  }
  requireDuration("limits.wallMs", assignment.limits?.wallMs);
  return { ...assignment, root };
}

const inside = (dir: string, file: string): boolean => file === dir || file.startsWith(dir + path.sep);

function requireDuration(name: string, ms: number | undefined): void {
  if (ms === undefined || (Number.isInteger(ms) && ms > 0 && ms <= MAX_TIMER_MS)) return;
  throw new Error(`${name} must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}`);
}
