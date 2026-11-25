import { isUtf8 } from "node:buffer";
import { readlink } from "node:fs/promises";

/** What a link says. Throws if that is not text, which would be read as another name. */
export async function readLink(file: string): Promise<string> {
  const target = await readlink(file, { encoding: "buffer" });
  if (!isUtf8(target)) throw new Error(`the target of the link ${file} is not UTF-8`);
  return target.toString("utf8");
}
