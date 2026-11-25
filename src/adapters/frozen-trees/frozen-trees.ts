import path from "node:path";
import type { FrozenTrees } from "../../ports/frozen-trees.ts";
import type { StartProcess } from "../../ports/start-process.ts";
import { requireAccepted } from "./accepted-directory.ts";
import { copyTree } from "./copy-tree.ts";
import { removeTree } from "./remove-tree.ts";
import { createTools } from "./tools.ts";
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
      const discard = () => removeTree(to).catch(() => {});
      try {
        return { tree: await copyTree(root, to, tools, signal), directory: to, discard };
      } catch (error) {
        await discard();
        throw error;
      }
    },
  };
}
