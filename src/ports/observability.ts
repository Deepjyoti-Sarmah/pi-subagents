import type { RunId } from "../schema/run-id.ts";
import type { RunLogEvent } from "../schema/run-log.ts";

export type { RunCounters } from "../schema/run-counters.ts";
export type { RunLogEvent } from "../schema/run-log.ts";

export interface RunLogger {
  append(run: RunId, event: RunLogEvent): Promise<void>;
  status(): { available: boolean; gap: boolean };
}
