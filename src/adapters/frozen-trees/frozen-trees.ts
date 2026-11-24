import * as fs from "node:fs/promises";
import path from "node:path";
import type { FrozenTrees } from "../../ports/frozen-trees.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { copyTree } from "./copy-tree.ts";
import { createTools, type Tools } from "./tools.ts";
import { treeId } from "./tree-id.ts";

/** Keeps frozen copies in `directory`, which exists. */
export function createFrozenTrees(directory: string, startProcess: StartProcess, env: Readonly<Record<string, string>>): FrozenTrees {
  const tools = createTools(startProcess, env);
  return {
    identify: treeId,
    async freeze(root, name, signal) {
      const to = path.join(directory, name);
      // Best effort: a copy that cannot be removed is litter, not a verdict.
      const discard = () => removeTree(to, tools).catch(() => {});
      try {
        return { tree: await copyTree(root, to, tools, signal), directory: to, discard };
      } catch (error) {
        await discard();
        throw error;
      }
    },
  };
}

async function removeTree(tree: string, tools: Tools): Promise<void> {
  try {
    await fs.rm(tree, { recursive: true, force: true });
  } catch {
    // The copy has the root's modes, and nothing can be removed from a read-only directory.
    await tools.mustRun(["chmod", "-R", "u+rwx", "--", tree], AbortSignal.timeout(60_000));
    await fs.rm(tree, { recursive: true, force: true });
  }
}
