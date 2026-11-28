import { spawnSync } from "node:child_process";
import { open, statfs, type FileHandle } from "node:fs/promises";

const LOCAL_FILESYSTEMS = new Set([0xEF53, 0x58465342, 0x9123683E, 0x01021994, 0x794C7630]);

export interface StateLock {
  close(): Promise<void>;
}

/** Holds a flock on the state directory's open file description for this supervisor's lifetime. */
export async function openStateLock(stateDir: string): Promise<StateLock> {
  const filesystem = await statfs(stateDir);
  if (!LOCAL_FILESYSTEMS.has(filesystem.type)) throw new Error("state directory must be on a supported local filesystem");

  const directory: FileHandle = await open(stateDir, "r");
  try {
    const result = spawnSync("/usr/bin/flock", ["-n", "3"], {
      stdio: ["ignore", "ignore", "pipe", directory.fd],
      encoding: "utf8",
    });
    if (result.error) throw new Error(`could not run flock: ${result.error.message}`);
    if (result.status !== 0) throw new Error("state directory is already owned");
    return { close: () => directory.close() };
  } catch (error) {
    await directory.close();
    throw error;
  }
}
