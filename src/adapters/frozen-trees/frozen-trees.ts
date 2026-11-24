import * as fs from "node:fs/promises";
import path from "node:path";
import type { FrozenTrees } from "../../ports/frozen-trees.ts";
import { copyTree } from "./copy-tree.ts";
import { mustRun, type Env } from "./run-tool.ts";
import { treeId } from "./tree-id.ts";

/** Keeps frozen copies in `directory`, which exists. */
export function createFrozenTrees(directory: string, env: Env): FrozenTrees {
  return {
    identify: treeId,
    async freeze(root, name, signal) {
      const to = path.join(directory, name);
      // Best effort: a copy that cannot be removed is litter, not a verdict.
      const discard = () => removeTree(to, env).catch(() => {});
      try {
        return { tree: await copyTree(root, to, env, signal), directory: to, discard };
      } catch (error) {
        await discard();
        throw error;
      }
    },
  };
}

async function removeTree(tree: string, env: Env): Promise<void> {
  try {
    await fs.rm(tree, { recursive: true, force: true });
  } catch {
    // The copy has the root's modes, and nothing can be removed from a read-only directory.
    await mustRun(["chmod", "-R", "u+rwx", "--", tree], env, AbortSignal.timeout(60_000));
    await fs.rm(tree, { recursive: true, force: true });
  }
}
