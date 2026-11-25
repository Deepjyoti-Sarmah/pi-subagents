import { realpath } from "node:fs/promises";
import type { AcceptedRoot } from "../../ports/frozen-trees.ts";
import { directoryId } from "./accepted-directory.ts";

export async function resolveDirectory(
  name: string,
): Promise<({ kind: "directory" } & AcceptedRoot) | { kind: "unusable"; reason: string }> {
  try {
    const path = await realpath(name);
    return { kind: "directory", path, id: await directoryId(path) };
  } catch (error) {
    return { kind: "unusable", reason: String(error) };
  }
}
