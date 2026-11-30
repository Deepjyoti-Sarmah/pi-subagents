import type { RunId } from "../schema/run-id.ts";
import type { RunCounters } from "../schema/run-counters.ts";

export type { RunCounters } from "../schema/run-counters.ts";

export interface RunLogEvent {
  event: string;
  from: string;
  to: string;
  reason?: string;
  counters: RunCounters;
}

export interface RunLogger {
  append(run: RunId, event: RunLogEvent): Promise<void>;
  status(): { available: boolean; gap: boolean };
}
