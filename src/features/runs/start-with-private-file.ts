// Gives a child its private file. It is removed only once nothing of the run is alive, by whoever ends the run.
import type { StartOutcome } from "../../ports/child-process.ts";
import type { OwnPrivateFile } from "../../ports/private-files.ts";
import type { PrivateFile } from "../../schema/child-config.ts";

export async function startWithPrivateFile(
  file: Pick<OwnPrivateFile, "write">,
  text: string,
  start: (written: PrivateFile) => Promise<StartOutcome>,
): Promise<StartOutcome> {
  let written: PrivateFile;
  try {
    written = await file.write(text);
  } catch (error) {
    return { kind: "unstartable", reason: `the private assignment file could not be written: ${String(error)}` };
  }
  return start(written);
}
