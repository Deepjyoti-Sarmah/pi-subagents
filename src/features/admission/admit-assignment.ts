// Decides whether an assignment may start. Refuses before anything has happened.
import path from "node:path";
import { Value } from "typebox/value";
import { AgentType, Assignment, MAX_TASK_BYTES } from "../../schema/assignment.ts";

export type Admission =
  | { kind: "admitted"; assignment: Assignment; agent: AgentType }
  | { kind: "refused"; reason: string };

export type ResolveDirectory = (name: string) => Promise<{ kind: "directory"; path: string } | { kind: "unusable"; reason: string }>;

/** Returns the first problem with a set of agent types, or null. */
export function problemWithAgents(agents: Readonly<Record<string, AgentType>>): string | null {
  for (const [name, agent] of Object.entries(agents)) {
    if (!Value.Check(AgentType, agent)) return `agent type ${name} ${JSON.stringify(agent)}: ${firstError(AgentType, agent)}`;
  }
  return null;
}

/** An admitted assignment is a private copy whose root is a real path. */
export async function admitAssignment(
  given: Assignment,
  agents: Readonly<Record<string, AgentType>>,
  stateDir: string,
  resolveDirectory: ResolveDirectory,
): Promise<Admission> {
  if (!Value.Check(Assignment, given)) return refuse(`bad assignment: ${firstError(Assignment, given)}`);
  const bytes = Buffer.byteLength(given.task);
  if (bytes > MAX_TASK_BYTES) return refuse(`the task has ${bytes} bytes; at most ${MAX_TASK_BYTES} are allowed`);
  if (!given.task.isWellFormed()) return refuse("the task is not well-formed Unicode, so it would not arrive as given");
  const agent = Object.hasOwn(agents, given.agent) ? agents[given.agent] : undefined;
  if (!agent) return refuse(`unknown agent type ${given.agent}`);
  const resolved = await resolveDirectory(given.root);
  if (resolved.kind === "unusable") return refuse(`the root ${given.root} cannot be used: ${resolved.reason}`);
  const root = resolved.path;
  if (isInside(root, stateDir)) return refuse(`the root ${root} contains the state directory, which a child must not reach`);
  if (isInside(stateDir, root)) return refuse(`the root ${root} is inside the state directory, which a child must not reach`);
  const stray = given.scope?.find((entry) => !isInside(root, path.resolve(root, entry)));
  if (stray !== undefined) return refuse(`the scope entry ${stray} is outside the root`);
  return { kind: "admitted", assignment: { ...structuredClone(given), root }, agent: structuredClone(agent) };
}

const refuse = (reason: string): Admission => ({ kind: "refused", reason });

const isInside = (dir: string, file: string): boolean => file === dir || file.startsWith(dir + path.sep);

function firstError(schema: typeof AgentType | typeof Assignment, value: unknown): string {
  const [error] = Value.Errors(schema, value);
  return error ? `${error.instancePath} ${error.message}` : "does not match its schema";
}
