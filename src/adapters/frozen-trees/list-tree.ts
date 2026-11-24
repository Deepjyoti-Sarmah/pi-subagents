import * as fs from "node:fs/promises";
import path from "node:path";
import { portableLink } from "./portable-link.ts";
import { readLink } from "./read-link.ts";

export interface Entry {
  relative: string;
  absolute: string;
  /** `git_pointer`: a .git that is not a directory, so it names a repository somewhere else. */
  kind: "directory" | "file" | "symlink" | "git_pointer";
  mode: number;
  /** For a symlink: what it says, and what it has to say in a copy of `origin`. */
  link: string;
  portable: string;
}

/** Everything in `tree`, which is `origin` or a copy of it, in a fixed order. Throws at what cannot be copied. */
export async function listTree(tree: string, origin: string, signal: AbortSignal, below = ""): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const name of (await fs.readdir(path.join(tree, below))).sort()) {
    signal.throwIfAborted();
    const entry = await readEntry(tree, origin, path.join(below, name));
    entries.push(entry);
    if (entry.kind === "directory") for (const inner of await listTree(tree, origin, signal, entry.relative)) entries.push(inner);
  }
  return entries;
}

async function readEntry(tree: string, origin: string, relative: string): Promise<Entry> {
  const absolute = path.join(tree, relative);
  const stat = await fs.lstat(absolute);
  const found = { relative, absolute, mode: stat.mode & 0o7777, link: "", portable: "" };
  if (stat.isDirectory()) return { ...found, kind: "directory" };
  if (path.basename(relative) === ".git") return { ...found, kind: "git_pointer" };
  if (stat.isFile()) return { ...found, kind: "file" };
  if (!stat.isSymbolicLink()) throw new Error(`cannot copy special file ${relative}`);
  const link = await readLink(absolute);
  return { ...found, kind: "symlink", mode: 0, link, portable: await portableLink(origin, relative, link) };
}
