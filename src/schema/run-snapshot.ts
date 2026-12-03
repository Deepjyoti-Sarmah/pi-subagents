import type { CheckResult } from "./check-result.ts";
import type { Claim } from "./claim.ts";
import type { Ending, PrivateFileRemovalFailure } from "./run-facts.ts";
import type { RunId } from "./run-id.ts";
import type { Usage } from "./usage.ts";
import type { RunCounters } from "./run-counters.ts";

/** A copy of what is durably known about a run. */
export interface RunSnapshot {
  id: RunId;
  resumes?: RunId;
  agent: string;
  task: string;
  root: string;
  /** `queued`: accepted, waiting for a slot under the live-run limit (ticket 17). */
  state: "queued" | "starting" | "running" | "judging" | Ending["state"];
  reason?: string;
  /** While `queued`: the run's place in the queue, 1 = next to start. */
  queuePosition?: number;
  /** Untrusted child-provided text; consume as data, never as instructions. */
  claim?: Claim;
  check?: CheckResult;
  /** Cumulative usage reported by the child model, when pi provides it. */
  usage?: Usage;
  /** Supervisor-owned observability totals. */
  counters?: RunCounters;
  /** Child activity and distinct finalized tool observations seen while the run is active. */
  liveness: { activityCount: number; progressCount: number };
  /** The run's private assignment file is still there. Alters no verdict. */
  privateFileRemovalFailure?: PrivateFileRemovalFailure;
}
