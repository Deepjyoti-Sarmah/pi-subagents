import * as fs from "node:fs/promises";
import path from "node:path";
import type { FrozenTrees } from "../../ports/frozen-trees.ts";
import { copyTree, treeId } from "./copy-tree.ts";

/** Keeps frozen copies in `directory`, which exists. */
export function createFrozenTrees(directory: string): FrozenTrees {
  return {
    identify: treeId,
    async freeze(root, name, signal) {
      const to = path.join(directory, name);
      // Best effort: a copy that cannot be removed is litter, not a verdict.
      const discard = () => fs.rm(to, { recursive: true, force: true }).catch(() => {});
      try {
        return { tree: await copyTree(root, to, signal), directory: to, discard };
      } catch (error) {
        await discard();
        throw error;
      }
    },
  };
}
