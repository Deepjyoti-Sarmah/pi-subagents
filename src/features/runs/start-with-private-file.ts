// Gives a child its private file for as long as the child lives, and no longer.
import type { StartOutcome } from "../../ports/child-process.ts";
import type { PrivateFiles } from "../../ports/private-files.ts";
import type { PrivateFile } from "../../schema/child-config.ts";

export async function startWithPrivateFile(
  files: PrivateFiles,
  name: string,
  text: string,
  start: (written: PrivateFile) => Promise<StartOutcome>,
): Promise<StartOutcome> {
  let given: Awaited<ReturnType<PrivateFiles["write"]>>;
  try {
    given = await files.write(name, text);
  } catch (error) {
    return { kind: "unstartable", reason: `the private assignment file could not be written: ${String(error)}` };
  }
  const { written } = given;
  // A run must be able to end even if its file cannot be removed.
  const remove = () => given.remove().catch((error: unknown) => process.emitWarning(`${written.file} was not removed: ${String(error)}`));
  let outcome: StartOutcome;
  try {
    outcome = await start(written);
  } catch (error) {
    await remove();
    throw error;
  }
  if (outcome.kind === "unstartable") {
    await remove();
    return outcome;
  }
  const { child } = outcome;
  return {
    kind: "started",
    child: {
      identity: child.identity,
      prompt: (message) => child.prompt(message),
      async stop() {
        await child.stop();
        await remove();
      },
    },
  };
}
