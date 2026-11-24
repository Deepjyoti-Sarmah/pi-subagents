import type { CheckResult } from "./check-result.ts";
import type { Claim } from "./claim.ts";
import type { Ending } from "./run-facts.ts";
import type { RunId } from "./run-id.ts";

/** A copy of what is durably known about a run. */
export interface RunSnapshot {
  id: RunId;
  agent: string;
  task: string;
  root: string;
  state: "starting" | "running" | "judging" | Ending["state"];
  reason?: string;
  claim?: Claim;
  check?: CheckResult;
}
