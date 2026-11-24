import { realpath, stat } from "node:fs/promises";

export async function resolveDirectory(
  name: string,
): Promise<{ kind: "directory"; path: string } | { kind: "unusable"; reason: string }> {
  try {
    const path = await realpath(name);
    return (await stat(path)).isDirectory() ? { kind: "directory", path } : { kind: "unusable", reason: "not a directory" };
  } catch (error) {
    return { kind: "unusable", reason: String(error) };
  }
}
