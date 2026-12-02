import type { RunId } from "../schema/run-id.ts";
import type { RunCounters } from "../schema/run-counters.ts";

export type { RunCounters } from "../schema/run-counters.ts";

/** What a viewer reads (ticket 15, decision 8). Every text is redacted before it gets here. */
export type RunLogEvent =
  | {
    kind: "transition";
    event: string;
    from: string;
    to: string;
    reason?: string;
    /** Output of the last check that did not pass, on an ending that is not done. */
    check?: string;
    counters: RunCounters;
  }
  /** Once, when the run is accepted. `task` is the first line only. */
  | { kind: "start"; agent: string; task: string; scope?: string[] }
  | { kind: "tool"; tool: string; path?: string };

export interface RunLogger {
  append(run: RunId, event: RunLogEvent): Promise<void>;
  status(): { available: boolean; gap: boolean };
}
