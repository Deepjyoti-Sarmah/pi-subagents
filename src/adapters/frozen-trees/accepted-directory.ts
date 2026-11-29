// What a directory is, whatever leads to it by name: a path can be given to something else at any time.
import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import type { AcceptedRoot } from "../../ports/frozen-trees.ts";

/** The identity of the directory that `path` itself is. Throws if it is something else, such as a link to one. */
export async function directoryId(path: string): Promise<string> {
  const found = await lstatDirectory(path);
  const mount = await mountId(path, found);
  return `${found.dev}:${found.ino}:${mount}`;
}

export async function mountId(path: string, expected?: Awaited<ReturnType<typeof lstatDirectory>>): Promise<string> {
  const handle = await lstatDirectory(path);
  const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await readFile(`/proc/self/fdinfo/${fd.fd}`, "utf8");
    const [, mount] = /^mnt_id:\s*(\d+)$/m.exec(info) ?? [];
    if (mount === undefined) throw new Error(`cannot tell which mount contains ${path}`);
    const opened = await fd.stat({ bigint: true });
    if (opened.dev !== handle.dev || opened.ino !== handle.ino ||
      (expected !== undefined && (opened.dev !== expected.dev || opened.ino !== expected.ino))) {
      throw new Error(`${path} changed while its mount was identified`);
    }
    return mount;
  } finally {
    await fd.close();
  }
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
