import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { listTree, type Entry } from "./list-tree.ts";

/** Names, kinds, permissions and contents, except what is called .git, which git itself rewrites. Not times. */
export async function treeId(root: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for (const entry of await listTree(root, root, signal)) {
    if (entry.relative.split(path.sep).includes(".git")) continue;
    hash.update(JSON.stringify([entry.relative, entry.kind, entry.mode, await contentOf(entry, signal)]) + "\n");
  }
  return hash.digest("hex");
}

async function contentOf(entry: Entry, signal: AbortSignal): Promise<string> {
  switch (entry.kind) {
    case "file":
      return fileId(entry.absolute, signal);
    case "symlink":
      return entry.portable;
    case "directory": case "git_pointer":
      return "";
    default:
      return entry.kind satisfies never;
  }
}

async function fileId(file: string, signal: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash, { signal });
  return hash.digest("hex");
}
