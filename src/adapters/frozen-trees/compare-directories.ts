// Compares directories by identity (device, inode), so that a bind mount does not hide what a directory is.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Knows `kept` and the directories directly in it. A directory bound from deeper inside `kept` is not recognized:
 * nothing about it says where it came from.
 */
export function createCompareTo(kept: string): (directory: string) => Promise<"contains" | "is inside" | "apart"> {
  return async (directory) => {
    const [own, ...above] = await lineage(directory);
    const [keptOwn, ...keptAbove] = await lineage(kept);
    if (own === undefined || keptOwn === undefined) throw new Error("a directory has no identity");
    if (own === keptOwn || keptAbove.includes(own)) return "contains";
    const inside = [keptOwn, ...(await Promise.all((await directoriesIn(kept)).map(identity)))];
    return [own, ...above].some((id) => inside.includes(id)) ? "is inside" : "apart";
  };
}

/** The identity of a directory, then those of its ancestors. */
async function lineage(directory: string): Promise<string[]> {
  const parent = path.dirname(directory);
  return [await identity(directory), ...(parent === directory ? [] : await lineage(parent))];
}

async function identity(directory: string): Promise<string> {
  const { dev, ino } = await stat(directory, { bigint: true });
  return `${dev}:${ino}`;
}

async function directoriesIn(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(directory, entry.name));
}
