import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

/** Opens a file for reading. Throws if it is something else by now: to open a pipe would wait, beyond any deadline. */
export async function openFile(file: string, links: "follow links" | "refuse links"): Promise<FileHandle> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | (links === "refuse links" ? constants.O_NOFOLLOW : 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${file} is not a file any more`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
