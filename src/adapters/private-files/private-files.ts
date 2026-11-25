// Files for one reader: 0600 in a 0700 directory whatever the umask, never through a link, never over another file.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import type { OwnPrivateFile, PrivateFiles } from "../../ports/private-files.ts";
import { PrivateFileRemovalFailure } from "../../schema/run-facts.ts";
import { SystemError } from "../../schema/system-error.ts";

const EXCLUSIVE = constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY;

export function createPrivateFiles(directory: string): PrivateFiles {
  return { prepare: (name) => ownFile(directory, path.join(directory, name)) };
}

function ownFile(directory: string, file: string): OwnPrivateFile {
  let made = false;
  return {
    async write(text) {
      await ensurePrivate(directory);
      const content = Buffer.from(text, "utf8");
      const handle = await open(file, EXCLUSIVE, 0o600);
      made = true;
      try {
        await handle.chmod(0o600);
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      return { file, bytes: content.length, sha256: createHash("sha256").update(content).digest("hex") };
    },
    async remove() {
      if (!made) return null;
      try {
        await rm(file, { force: true });
        return null;
      } catch (error) {
        return failureOf(error);
      }
    },
  };
}

/** Only the code of `error`: its text may hold anything. */
function failureOf(error: unknown): PrivateFileRemovalFailure {
  const failure = { code: Value.Check(SystemError, error) ? error.code : "" };
  return Value.Check(PrivateFileRemovalFailure, failure) ? failure : { code: "UNKNOWN" };
}

async function ensurePrivate(directory: string): Promise<void> {
  await mkdir(directory, { mode: 0o700 }).catch((error: unknown) => {
    if (!Value.Check(SystemError, error) || error.code !== "EEXIST") throw error;
  });
  const found = await lstat(directory);
  if (!found.isDirectory() || found.uid !== process.getuid?.()) throw new Error(`${directory} is not a directory of this user`);
  await chmod(directory, 0o700);
}
