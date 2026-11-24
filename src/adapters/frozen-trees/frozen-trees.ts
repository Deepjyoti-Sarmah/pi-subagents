import * as fs from "node:fs/promises";
import path from "node:path";
import type { FrozenTrees } from "../../ports/frozen-trees.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { lstatDirectory, requireAccepted } from "./accepted-directory.ts";
import { copyTree } from "./copy-tree.ts";
import { createTools, type Tools } from "./tools.ts";
import { treeId } from "./tree-id.ts";

/** Keeps frozen copies in `directory`, which exists. */
export function createFrozenTrees(directory: string, startProcess: StartProcess, env: Readonly<Record<string, string>>): FrozenTrees {
  const tools = createTools(startProcess, env);
  return {
    async identify(root, signal) {
      await requireAccepted(root);
      const tree = await treeId(root.path, signal);
      await requireAccepted(root);
      return tree;
    },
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
  // What could not be opened up, such as a file that has just gone, matters only if removing then fails.
  await openUp(tree, tools).catch(() => {});
  await fs.rm(tree, { recursive: true, force: true });
}

/** The copy has the root's modes, and nothing can be removed from a read-only directory. */
async function openUp(tree: string, tools: Tools): Promise<void> {
  await lstatDirectory(tree); // chmod follows a link that it is given
  await tools.mustRun(["chmod", "-R", "u+rwx", "--", tree], AbortSignal.timeout(60_000));
}
