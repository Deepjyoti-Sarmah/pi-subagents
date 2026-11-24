// A private copy of a root, from which neither links nor git's own pointers lead back to the live one.
import * as fs from "node:fs/promises";
import path from "node:path";
import { listTree, type Entry } from "./list-tree.ts";
import { mustRun, runTool, type Env } from "./run-tool.ts";
import { treeId } from "./tree-id.ts";

/** Copies `root` to `to` (which must not exist) and returns the copy's tree identity. */
export async function copyTree(root: string, to: string, env: Env, signal: AbortSignal): Promise<string> {
  // Node can copy neither the times of links nor nanoseconds, and build tools compare them.
  await mustRun(["cp", "-a", "--reflink=auto", "-T", "--", root, to], env, signal);
  for (const entry of await listTree(to, root, signal)) {
    signal.throwIfAborted();
    await detach(entry, env, signal);
  }
  return treeId(to, signal);
}

async function detach(entry: Entry, env: Env, signal: AbortSignal): Promise<void> {
  switch (entry.kind) {
    case "git_pointer":
      return changeUnnoticed(entry, env, signal, () => fs.rm(entry.absolute));
    case "symlink":
      if (entry.portable === entry.link) return;
      return changeUnnoticed(entry, env, signal, () => replaceLink(entry, env, signal));
    case "directory":
      if (path.basename(entry.relative) === ".git") await detachRepository(entry.absolute, env, signal);
      return;
    case "file":
      return;
    default:
      return entry.kind satisfies never;
  }
}

async function replaceLink(entry: Entry, env: Env, signal: AbortSignal): Promise<void> {
  const { mtimeNs } = await fs.lstat(entry.absolute, { bigint: true });
  await fs.rm(entry.absolute);
  await fs.symlink(entry.portable, entry.absolute);
  await setTime(entry.absolute, mtimeNs, env, signal);
}

/** Changes an entry of a directory without a trace on the directory: its mode and time stay the root's. */
async function changeUnnoticed(entry: Entry, env: Env, signal: AbortSignal, change: () => Promise<void>): Promise<void> {
  const directory = path.dirname(entry.absolute);
  const { mode, mtimeNs } = await fs.stat(directory, { bigint: true });
  const permissions = Number(mode & 0o7777n);
  await fs.chmod(directory, permissions | 0o700);
  await change();
  await fs.chmod(directory, permissions);
  await setTime(directory, mtimeNs, env, signal);
}

async function setTime(file: string, mtimeNs: bigint, env: Env, signal: AbortSignal): Promise<void> {
  const before1970 = mtimeNs < 0n;
  const size = (before1970 ? -mtimeNs : mtimeNs).toString().padStart(10, "0");
  const time = `@${before1970 ? "-" : ""}${size.slice(0, -9)}.${size.slice(-9)}`;
  await mustRun(["touch", "-h", "-m", "-d", time, "--", file], env, signal);
}

/** Files by which a git directory names its worktrees, its work tree or a repository that it is part of. */
const POINTERS = ["commondir", "gitdir", "worktrees"];

async function detachRepository(git: string, env: Env, signal: AbortSignal): Promise<void> {
  for (const name of POINTERS) await fs.rm(path.join(git, name), { recursive: true, force: true });
  for (const name of ["config", "config.worktree"]) await removeWorkTreeSetting(path.join(git, name), env, signal);
}

async function removeWorkTreeSetting(config: string, env: Env, signal: AbortSignal): Promise<void> {
  const text = await fs.readFile(config, "utf8").catch(() => "");
  if (!/worktree/i.test(text)) return;
  const { code, stderr } = await runTool(["git", "config", "--file", config, "--unset-all", "core.worktree"], env, signal);
  const NOT_SET = 5;
  if (code !== 0 && code !== NOT_SET) throw new Error(`git config failed (exit ${code}): ${stderr.trim()}`);
}
