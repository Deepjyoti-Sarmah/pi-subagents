// Files for one reader: 0600 in a 0700 directory whatever the umask, never through a link, never over another file.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import type { PrivateFiles } from "../../ports/private-files.ts";
import { SystemError } from "../../schema/system-error.ts";

const EXCLUSIVE = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

export function createPrivateFiles(directory: string): PrivateFiles {
  return {
    async write(name, text) {
      await ensurePrivate(directory);
      const file = path.join(directory, name);
      const content = Buffer.from(text, "utf8");
      const handle = await open(file, EXCLUSIVE, 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(content);
      } catch (error) {
        await rm(file, { force: true });
        throw error;
      } finally {
        await handle.close();
      }
      const sha256 = createHash("sha256").update(content).digest("hex");
      return { written: { file, bytes: content.length, sha256 }, remove: () => rm(file, { force: true }) };
    },
  };
}

async function ensurePrivate(directory: string): Promise<void> {
  await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
    if (!Value.Check(SystemError, error) || error.code !== "EEXIST") throw error;
  });
  const found = await lstat(directory);
  if (!found.isDirectory() || found.uid !== process.getuid?.()) throw new Error(`${directory} is not a directory of this user`);
  await chmod(directory, 0o700);
}
