import { constants } from "node:fs";
import { open, readdir, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import type { IdentifyProcess } from "../../ports/process-identity.ts";
import { PrivateFileRemovalFailure, ProcessIdentity, type PrivateFileRemovalFailure as PrivateFileRemovalFailureType } from "../../schema/run-facts.ts";
import { RunId } from "../../schema/run-id.ts";
import { SystemError } from "../../schema/system-error.ts";

/** Removes only files for runs whose recorded supervisor process identity no longer exists. */
export async function removeDeadAssignments(
  stateDir: string,
  records: readonly Record<string, unknown>[],
  identify: IdentifyProcess,
): Promise<Map<Static<typeof RunId>, PrivateFileRemovalFailureType>> {
  const failures = new Map<Static<typeof RunId>, PrivateFileRemovalFailureType>();
  const owners = new Map<string, Static<typeof ProcessIdentity>>();
  let owner: Static<typeof ProcessIdentity> | undefined;
  for (const record of records) {
    if (record.type === "supervisor_opened" && Value.Check(ProcessIdentity, record.process)) owner = Value.Parse(ProcessIdentity, record.process);
    if (record.type === "run_accepted" && Value.Check(RunId, record.run) && owner !== undefined) owners.set(record.run, owner);
  }
  const directory = path.join(stateDir, "assignments");
  let handle: FileHandle;
  try {
    handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (error) {
    if (isMissing(error) || hasCode(error, "ENOTDIR") || hasCode(error, "ELOOP")) return failures;
    throw error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isDirectory() || metadata.uid !== process.getuid?.()) return failures;
    const anchored = `/proc/self/fd/${handle.fd}`;
    const names = await readdir(anchored);
    for (const name of names) {
      if (!name.endsWith(".json") || !Value.Check(RunId, name.slice(0, -5))) continue;
      const identity = owners.get(name.slice(0, -5));
      if (identity === undefined || identity.startTicks === null || identity.bootId === null) continue;
      const current = await identify(identity.pid);
      if (current.startTicks === identity.startTicks && current.bootId === identity.bootId) continue;
      await rm(path.join(anchored, name), { force: true }).catch((error: unknown) => {
        const run = Value.Parse(RunId, name.slice(0, -5));
        failures.set(run, failureOf(error));
      });
    }
  } finally {
    await handle.close();
  }
  return failures;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function failureOf(error: unknown): PrivateFileRemovalFailureType {
  const failure = { code: Value.Check(SystemError, error) ? error.code : "" };
  return Value.Check(PrivateFileRemovalFailure, failure) ? Value.Parse(PrivateFileRemovalFailure, failure) : { code: "UNKNOWN" };
}
