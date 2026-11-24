export interface FrozenTree {
  /** Identity of the copy's contents, taken from the copy. */
  tree: string;
  directory: string;
  discard(): Promise<void>;
}

export interface FrozenTrees {
  /** Copies `root`. Rejects if it cannot be copied faithfully; nothing is left behind then. */
  freeze(root: string, name: string, signal: AbortSignal): Promise<FrozenTree>;
  /** Identity of a tree as it is now, comparable with FrozenTree.tree. */
  identify(root: string, signal: AbortSignal): Promise<string>;
}
