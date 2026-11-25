import type { Ending } from "../../schema/run-facts.ts";

const DEFAULT_WALL_MS = 30 * 60_000;

/** Ends a run as timed_out once its child has had `wallMs`. Returns a function that lifts the limit. */
export function startWallLimit(wallMs: number | undefined, expire: (ending: Ending) => void): () => void {
  const ms = wallMs ?? DEFAULT_WALL_MS;
  const timer = setTimeout(() => expire({ state: "timed_out", reason: `the run exceeded its wall limit of ${ms} ms` }), ms);
  return () => clearTimeout(timer);
}
