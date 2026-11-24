// Removes a copy, with all that a check left in it, and changes nothing that is elsewhere too: a file can be a hard
// link and a directory a mount. Directories are held open and named by their handle, so no link is ever followed.
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { SystemError } from "../../schema/system-error.ts";

/** Linux's, which node does not name: opens what may not be read, so that it can be made readable. */
const O_PATH = 0o10000000;

interface Directory {
  /** Leads to the open directory, whatever its name leads to by now. */
  path: string;
  mode: number;
  /** The mount that it is in: a device would not tell a bind mount. */
  mount: string;
}

/** Throws at what cannot be removed, and where something is mounted. */
export async function removeTree(tree: string): Promise<void> {
  await withDirectory(path.dirname(tree), (parent) => removeEntry(parent, Buffer.from(path.basename(tree))));
}

async function removeEntry(parent: Directory, name: Buffer): Promise<void> {
  const entry = Buffer.concat([Buffer.from(`${parent.path}/`), name]);
  const problem = await codeOf(fs.unlink(entry));
  if (problem === "EISDIR") await removeDirectory(entry, parent.mount);
  else if (problem !== null && problem !== "ENOENT") throw new Error(`cannot remove ${entry}: ${problem}`);
}

async function removeDirectory(directory: Buffer, mount: string): Promise<void> {
  await withDirectory(directory, async (opened) => {
    if (opened.mount !== mount) throw new Error(`something is mounted at ${directory}`);
    // The copy has the root's modes, and nothing can be removed from a read-only directory.
    if ((opened.mode & 0o700) !== 0o700) await fs.chmod(opened.path, 0o700);
    for (const name of await fs.readdir(opened.path, { encoding: "buffer" })) await removeEntry(opened, name);
  });
  await fs.rmdir(directory);
}

async function withDirectory(name: string | Buffer, use: (directory: Directory) => Promise<void>): Promise<void> {
  const handle = await fs.open(name, O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = await handle.stat();
    await use({ path: `/proc/self/fd/${handle.fd}`, mode, mount: await mountOf(handle.fd) });
  } finally {
    await handle.close();
  }
}

async function mountOf(fd: number): Promise<string> {
  const [, mount] = /^mnt_id:\s*(\d+)$/m.exec(await fs.readFile(`/proc/self/fdinfo/${fd}`, "utf8")) ?? [];
  if (mount === undefined) throw new Error("cannot tell which mount a directory is in");
  return mount;
}

/** The code of the system error, or null if there was none. */
async function codeOf(work: Promise<void>): Promise<string | null> {
  try {
    await work;
    return null;
  } catch (error) {
    if (Value.Check(SystemError, error)) return error.code;
    throw error;
  }
}
