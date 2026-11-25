/** A directory, by what it is and not only by its name. */
export interface AcceptedRoot {
  path: string;
  id: string;
}

export interface FrozenTree {
  /** Identity of the copy's contents, taken from the copy. */
  tree: string;
  directory: string;
  discard(): Promise<void>;
}

export interface FrozenTrees {
  /**
   * Copies `root`. Rejects if it cannot be copied faithfully, or is not the accepted directory any more. What was
   * copied by then is removed, unless that fails too.
   */
  freeze(root: AcceptedRoot, name: string, signal: AbortSignal): Promise<FrozenTree>;
  /** Identity of `root` as it is now, comparable with FrozenTree.tree. Rejects if it is not the accepted directory any more. */
  identify(root: AcceptedRoot, signal: AbortSignal): Promise<string>;
}
