// What a directory is, whatever leads to it by name: a path can be given to something else at any time.
import { lstat, realpath } from "node:fs/promises";
import type { AcceptedRoot } from "../../ports/frozen-trees.ts";

/** The identity of the directory that `path` itself is. Throws if it is something else, such as a link to one. */
export async function directoryId(path: string): Promise<string> {
  const { dev, ino } = await lstatDirectory(path);
  return `${dev}:${ino}`;
}

export async function lstatDirectory(path: string) {
  const found = await lstat(path, { bigint: true });
  if (!found.isDirectory()) throw new Error(`${path} is not a directory`);
  return found;
}

/** Throws unless the root's path still leads to the directory that was accepted, through no link. */
export async function requireAccepted(root: AcceptedRoot): Promise<void> {
  const found = await findAt(root.path).catch((error: unknown) => String(error));
  if (found !== root.id) throw new Error(`the root is not the directory that was accepted: ${root.path} (${found})`);
}

async function findAt(path: string): Promise<string> {
  const real = await realpath(path);
  return real === path ? directoryId(path) : `it leads to ${real}`;
}
