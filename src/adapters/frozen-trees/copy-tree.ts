// A private copy of a root, and the identity of what is in it.
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

/** Copies `root` to `to` (which must not exist) and returns the copy's tree identity. */
export async function copyTree(root: string, to: string, signal: AbortSignal): Promise<string> {
  await fs.mkdir(to);
  for (const entry of await listTree(root)) {
    signal.throwIfAborted();
    const target = path.join(to, entry.relative);
    if (entry.kind === "directory") await fs.mkdir(target);
    else if (entry.kind === "symlink") await fs.symlink(entry.link, target);
    else await fs.copyFile(entry.absolute, target, constants.COPYFILE_FICLONE);
  }
  return treeId(to);
}

/** Names, kinds, permissions and contents, except the top-level .git, which git itself rewrites. */
export async function treeId(root: string): Promise<string> {
  const hash = createHash("sha256");
  for (const entry of await listTree(root)) {
    if (entry.relative === ".git" || entry.relative.startsWith(".git" + path.sep)) continue;
    const content = entry.kind === "file" ? await fileId(entry.absolute) : entry.kind === "symlink" ? entry.link : "";
    hash.update(JSON.stringify([entry.relative, entry.kind, entry.mode, content]) + "\n");
  }
  return hash.digest("hex");
}

interface Entry {
  relative: string;
  absolute: string;
  kind: "directory" | "file" | "symlink";
  mode: number;
  link: string;
}

async function listTree(root: string, below = ""): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const name of (await fs.readdir(path.join(root, below))).sort()) {
    const relative = path.join(below, name);
    const absolute = path.join(root, relative);
    const stat = await fs.lstat(absolute);
    // A linked worktree's .git file would let git in the copy change the real repository.
    if (relative === ".git" && !stat.isDirectory()) continue;
    if (stat.isDirectory()) {
      entries.push({ relative, absolute, kind: "directory", mode: 0, link: "" });
      for (const entry of await listTree(root, relative)) entries.push(entry);
    } else if (stat.isSymbolicLink()) {
      entries.push({ relative, absolute, kind: "symlink", mode: 0, link: await portableLink(root, absolute) });
    } else if (stat.isFile()) {
      entries.push({ relative, absolute, kind: "file", mode: stat.mode & 0o777, link: "" });
    } else {
      throw new Error(`cannot copy special file ${relative}`);
    }
  }
  return entries;
}

/** A link target that means the same in a copy: relative if it stays inside the root, absolute if it leaves. */
async function portableLink(root: string, absolute: string): Promise<string> {
  const target = path.resolve(path.dirname(absolute), await fs.readlink(absolute));
  const real = await fs.realpath(target).catch(() => target);
  for (const inside of [target, real]) {
    if (inside === root || inside.startsWith(root + path.sep)) return path.relative(path.dirname(absolute), inside) || ".";
  }
  return target;
}

async function fileId(file: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}
