// Decides whether an assignment may start. Refuses before anything has happened.
import path from "node:path";
import { Value } from "typebox/value";
import type { AcceptedRoot } from "../../ports/frozen-trees.ts";
import { AgentType, Assignment, MAX_SCOPE_BYTES, MAX_TASK_BYTES } from "../../schema/assignment.ts";
import { StablePath } from "../../schema/pi-paths.ts";

export type Admission =
  | { kind: "admitted"; assignment: Assignment; agent: AgentType; root: AcceptedRoot }
  | { kind: "refused"; reason: string };

export type ResolveDirectory = (name: string) => Promise<({ kind: "directory" } & AcceptedRoot) | { kind: "unusable"; reason: string }>;

/** How a directory relates to the state directory, by what they are and not by their names. */
export type CompareToState = (directory: string) => Promise<"contains" | "is inside" | "apart">;

/** Returns the first problem with a set of agent types, or null. */
export function problemWithAgents(agents: Readonly<Record<string, AgentType>>): string | null {
  for (const [name, agent] of Object.entries(agents)) {
    if (!Value.Check(AgentType, agent)) return `agent type ${name} ${JSON.stringify(agent)}: ${firstError(AgentType, agent)}`;
  }
  return null;
}

/** An admitted assignment is a private copy whose root is a real path. */
export async function admitAssignment(
  offered: Assignment,
  agents: Readonly<Record<string, AgentType>>,
  resolveDirectory: ResolveDirectory,
  compareToState: CompareToState,
): Promise<Admission> {
  const given = structuredClone(offered); // the caller may change its own while this waits
  if (!Value.Check(Assignment, given)) return refuse(`bad assignment: ${firstError(Assignment, given)}`);
  const tooBig = excess("task", given.task, MAX_TASK_BYTES) ?? excess("scope", (given.scope ?? []).join(""), MAX_SCOPE_BYTES);
  if (tooBig) return refuse(tooBig);
  if (!given.task.isWellFormed()) return refuse("the task is not well-formed Unicode, so it would not arrive as given");
  const agent = Object.hasOwn(agents, given.agent) ? agents[given.agent] : undefined;
  if (!agent) return refuse(`unknown agent type ${given.agent}; configured: ${Object.keys(agents).sort().join(", ") || "none"}`);
  const resolved = await resolveDirectory(given.root);
  if (resolved.kind === "unusable") return refuse(`the root ${given.root} cannot be used: ${resolved.reason}`);
  const root = resolved.path;
  if (!Value.Check(StablePath, root)) return refuse(`the root ${root} has a Unicode space or is not UTF-8, which pi would rewrite`);
  const relation = await compareToState(root);
  if (relation !== "apart") return refuse(`the root ${root} ${relation} the state directory, which a child must not reach`);
  const stray = given.scope?.find((entry) => !isInside(root, path.resolve(root, entry)));
  if (stray !== undefined) return refuse(`the scope entry ${stray} is outside the root`);
  return { kind: "admitted", assignment: { ...given, root }, agent: structuredClone(agent), root: { path: root, id: resolved.id } };
}

const excess = (what: string, text: string, most: number): string | null => {
  const bytes = Buffer.byteLength(text);
  return bytes > most ? `the ${what} has ${bytes} bytes; at most ${most} are allowed` : null;
};

const refuse = (reason: string): Admission => ({ kind: "refused", reason });

const isInside = (dir: string, file: string): boolean => file === dir || file.startsWith(dir + path.sep);

function firstError(schema: typeof AgentType | typeof Assignment, value: unknown): string {
  const [error] = Value.Errors(schema, value);
  return error ? `${error.instancePath} ${error.message}` : "does not match its schema";
}
