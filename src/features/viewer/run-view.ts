// What a viewer pane shows of one run, folded from its event-log records (ticket 15, decision 8).
import type { RunCounters } from "../../schema/run-counters.ts";
import type { RunLogRecord } from "../../schema/run-log.ts";

const TERMINAL = ["done", "unverified", "blocked", "failed", "cancelled", "timed_out", "crashed", "interrupted"] as const;
type Terminal = (typeof TERMINAL)[number];

export interface RunView {
  agent: string | null;
  /** How many paths the scope names; null for the whole root. Ticket 01 keeps the paths off disk. */
  scopeCount: number | null;
  counters: RunCounters | null;
  /** Wall time of the run's first record seen. */
  startedAt: number | null;
  lines: readonly string[];
  ending: { state: Terminal; reason: string | null; checkOutcome: "failed" | "unavailable" | null; at: number } | null;
  /** Records before the first one seen were rotated away. */
  gap: boolean;
}

export const emptyView: RunView = { agent: null, scopeCount: null, counters: null, startedAt: null, lines: [], ending: null, gap: false };

/** A run's records arrive in sequence order; one already folded in is ignored. */
export function foldRecord(view: RunView, record: RunLogRecord): RunView {
  const seen = { ...view, startedAt: view.startedAt ?? record.wallTime, gap: view.gap || (view.startedAt === null && record.seq > 1) };
  switch (record.kind) {
    case "start":
      return { ...seen, agent: record.agent, scopeCount: record.scopeCount ?? null };
    case "tool":
      return { ...seen, lines: [...view.lines, record.tool] };
    case "transition": {
      const counted = record.counters === undefined ? seen : { ...seen, counters: record.counters };
      const state = terminalState(record.to);
      if (state === null) return counted;
      return { ...counted, ending: { state, reason: record.reason ?? null, checkOutcome: record.checkOutcome ?? null, at: record.wallTime } };
    }
    default:
      return record satisfies never;
  }
}

/** done and unverified close the viewer; every other ending keeps it (decision 7). */
export function endingCloses(state: Terminal): boolean {
  switch (state) {
    case "done": case "unverified": return true;
    case "blocked": case "failed": case "cancelled": case "timed_out": case "crashed": case "interrupted": return false;
    default: return state satisfies never;
  }
}

const RESET = "\x1b[0m";
const colourOf = (state: Terminal): string => state === "done" ? "\x1b[32m" : state === "unverified" ? "\x1b[33m" : "\x1b[31m";

/** The lines of the view at wall time `now`. */
export function renderView(view: RunView, run: string, now: number): string[] {
  if (view.startedAt === null) return [`waiting for run ${run}`];
  const counters = view.counters;
  const elapsedMs = (view.ending?.at ?? now) - view.startedAt;
  const header = [
    view.agent ?? "(agent not logged)",
    `scope: ${view.scopeCount === null ? "whole root" : `${view.scopeCount} ${view.scopeCount === 1 ? "path" : "paths"}`}`,
    `requests ${counters?.requests ?? 0} · tokens ${counters?.totalTokens ?? 0} · elapsed ${Math.max(0, Math.floor(elapsedMs / 1000))}s`,
    ...(view.gap ? ["(earlier records were rotated away)"] : []),
  ];
  const rule = "─".repeat(40);
  const out = [...header, rule, ...view.lines];
  const ending = view.ending;
  if (ending === null) return out;
  out.push(rule, `${colourOf(ending.state)}${ending.state}${RESET}${ending.reason === null ? "" : ` · ${ending.reason}`}`);
  // The output is not in the event log (owner, 2026-12-04): subagents_check has it.
  if (ending.checkOutcome !== null) out.push(`check ${ending.checkOutcome} — see subagents_check`);
  return out;
}

export function terminalState(state: string): Terminal | null {
  return TERMINAL.find((terminal) => terminal === state) ?? null;
}
