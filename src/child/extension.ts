// Loaded by pi inside the child only: the `finish` tool and the path guard.
// The guard is a control on tool calls, not an OS boundary.
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { CHILD_CONFIG_ENV, ChildConfig } from "../schema/child-config.ts";
import { Claim } from "../schema/claim.ts";
import { SystemError } from "../schema/system-error.ts";

const PathInput = Type.Object({ path: Type.Optional(Type.String()) });

/** The part of pi's extension API used here (docs/extensions.md). */
interface Pi {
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
  on(
    event: "tool_call",
    handler: (event: { toolName: string; input: unknown }) => { block: true; reason: string } | undefined,
  ): void;
}

export default function childExtension(pi: Pi): void {
  // Throwing here makes pi exit: a child without its guard never runs.
  const config: unknown = JSON.parse(process.env[CHILD_CONFIG_ENV] ?? "null");
  if (!Value.Check(ChildConfig, config)) throw new Error(`${CHILD_CONFIG_ENV} is not a child configuration`);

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
    const relative = path.relative(config.root, real);
    if (relative.split(path.sep).includes(".git")) return blocked(".git is off limits");
    if ((toolName === "write" || toolName === "edit") && !inScope(config.scope, relative)) {
      return blocked(`${relative} is outside the scope of this assignment`);
    }
    input.path = real; // pi acts on exactly the path that was judged
    return undefined;
  });
}

const blocked = (reason: string) => ({ block: true, reason }) as const;

/** The real path `asked` names, symlinks resolved as far as they exist, or null if it is not in `root`. */
function inRoot(root: string, asked: string): string | null {
  const name = asked.replace(/^@/, ""); // as pi does
  if (/^~(\/|$)/.test(name) || /^file:/i.test(name) || PI_REWRITES.test(name)) return null; // pi would resolve these elsewhere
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

/** Unicode spaces, which pi replaces by plain ones. */
const PI_REWRITES = /[  -   　]/;

function isLink(file: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

const inScope = (scope: readonly string[], relative: string): boolean =>
  scope.some((entry) => {
    const allowed = path.normalize(entry).replace(/\/$/, "");
    return allowed === "." || relative === allowed || relative.startsWith(allowed + path.sep);
  });
