import type { ProcessIdentity } from "../../schema/run-facts.ts";
import { identifyProcess } from "./identify-process.ts";

/** Signals a recorded child only while all three Linux identity fields still name that process. */
export async function reapProcess(expected: ProcessIdentity | undefined): Promise<void> {
  if (expected === undefined || expected.startTicks === null || expected.bootId === null) return;
  const current = await identifyProcess(expected.pid);
  if (current.pid !== expected.pid || current.startTicks !== expected.startTicks || current.bootId !== expected.bootId) return;
  try {
    process.kill(expected.pid, "SIGKILL");
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ESRCH") throw error;
  }
}
