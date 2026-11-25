// A private copy of a root, from which neither links nor git's own pointers lead back to the live one.
import * as fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import type { AcceptedRoot } from "../../ports/frozen-trees.ts";
import { lstatDirectory, requireAccepted } from "./accepted-directory.ts";
import { listTree, type Entry } from "./list-tree.ts";
import { openFile } from "./open-file.ts";
import type { Tools } from "./tools.ts";
import { SystemError } from "../../schema/system-error.ts";
import { treeId } from "./tree-id.ts";

/** Copies `root` to `to` (which must not exist) and returns the copy's tree identity. */
export async function copyTree(root: AcceptedRoot, to: string, tools: Tools, signal: AbortSignal): Promise<string> {
  // Node can copy neither the times of links nor nanoseconds, and build tools compare them.
  await tools.mustRun(["cp", "-a", "--reflink=auto", "-T", "--", root.path, to], signal);
  await requireAccepted(root);
  // A link in place of the root was copied as one, and what is below it would be changed here: it is live.
  await lstatDirectory(to);
  const entries = await listTree(to, root.path, signal);
  for (const entry of entries) {
    signal.throwIfAborted();
    await detach(entry, tools, signal);
  }
  // Last: this removes entries that were listed, and it reads files by links that lead into the copy only by now.
  for (const entry of entries) if (isRepository(entry)) await detachRepository(entry.absolute, tools, signal);
  await requireAccepted(root); // where the links of the copy lead was read from the live root
  return treeId(to, signal);
}

async function detach(entry: Entry, tools: Tools, signal: AbortSignal): Promise<void> {
  switch (entry.kind) {
    case "git_pointer":
      return changeUnnoticed(entry, tools, signal, () => fs.rm(entry.absolute));
    case "symlink":
      if (entry.portable === entry.link) return;
      return changeUnnoticed(entry, tools, signal, () => replaceLink(entry, tools, signal));
    case "directory": case "file":
      return;
    default:
      return entry.kind satisfies never;
  }
}

async function replaceLink(entry: Entry, tools: Tools, signal: AbortSignal): Promise<void> {
  const { mtimeNs } = await fs.lstat(entry.absolute, { bigint: true });
  await fs.rm(entry.absolute);
  await fs.symlink(entry.portable, entry.absolute);
  await setTime(entry.absolute, mtimeNs, tools, signal);
}

/** Changes an entry of a directory without a trace on the directory: its mode and time stay the root's. */
async function changeUnnoticed(entry: Entry, tools: Tools, signal: AbortSignal, change: () => Promise<void>): Promise<void> {
  const directory = path.dirname(entry.absolute);
  const { mode, mtimeNs } = await fs.stat(directory, { bigint: true });
  const permissions = Number(mode & 0o7777n);
  await fs.chmod(directory, permissions | 0o700);
  await change();
  await fs.chmod(directory, permissions);
  await setTime(directory, mtimeNs, tools, signal);
}

async function setTime(file: string, mtimeNs: bigint, tools: Tools, signal: AbortSignal): Promise<void> {
  const before1970 = mtimeNs < 0n;
  const size = (before1970 ? -mtimeNs : mtimeNs).toString().padStart(10, "0");
  const time = `@${before1970 ? "-" : ""}${size.slice(0, -9)}.${size.slice(-9)}`;
  await tools.mustRun(["touch", "-h", "-m", "-d", time, "--", file], signal);
}

const isRepository = (entry: Entry): boolean => entry.kind === "directory" && path.basename(entry.relative) === ".git";

/** By these a git directory names a repository that it is part of, or its linked worktrees. */
const POINTERS = ["commondir", "worktrees"];

async function detachRepository(git: string, tools: Tools, signal: AbortSignal): Promise<void> {
  for (const name of POINTERS) await fs.rm(path.join(git, name), { recursive: true, force: true });
  for (const name of ["config", "config.worktree"]) await removeWorkTreeSetting(path.join(git, name), tools, signal);
}

async function removeWorkTreeSetting(config: string, tools: Tools, signal: AbortSignal): Promise<void> {
  const text = await readText(config).catch(emptyIfMissing);
  if (!/worktree/i.test(text)) return;
  await replaceLinkByFile(config, text);
  const { code, stderr } = await tools.run(["git", "config", "--file", config, "--unset-all", "core.worktree"], signal);
  const NOT_SET = 5;
  if (code !== 0 && code !== NOT_SET) throw new Error(`git config failed (exit ${code}): ${stderr.trim()}`);
}

/** Anything else that goes wrong leaves open what the file says. */
function emptyIfMissing(error: unknown): string {
  if (Value.Check(SystemError, error) && error.code === "ENOENT") return "";
  throw error;
}

/** Git writes through a link, and what is at its other end is not the copy's. */
async function replaceLinkByFile(file: string, text: string): Promise<void> {
  if (!(await fs.lstat(file)).isSymbolicLink()) return;
  await fs.rm(file);
  await fs.writeFile(file, text, { mode: 0o600, flag: "wx" });
}

async function readText(file: string): Promise<string> {
  const handle = await openFile(file, "follow links");
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
