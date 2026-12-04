// The event log a viewer tails (ticket 15, decisions 8 and 11). One writer, the supervisor; every text is redacted.
import { Type, type Static } from "typebox";
import { RunCounters } from "./run-counters.ts";
import { RunId } from "./run-id.ts";

export const RunLogEvent = Type.Union([
  Type.Object({
    kind: Type.Literal("transition"),
    event: Type.String(),
    from: Type.String(),
    to: Type.String(),
    reason: Type.Optional(Type.String()),
    /** Outcome of the last check that did not pass, on an ending that is not done. Never its output (owner, 2026-12-04). */
    checkOutcome: Type.Optional(Type.Union([Type.Literal("failed"), Type.Literal("unavailable")])),
    counters: Type.Optional(RunCounters),
  }),
  /** Once, when the run is accepted. Never the task nor the scope paths, only their number: ticket 01 keeps both off disk. */
  Type.Object({ kind: Type.Literal("start"), agent: Type.String(), scopeCount: Type.Optional(Type.Integer({ minimum: 0 })) }),
  Type.Object({ kind: Type.Literal("tool"), tool: Type.String() }),
]);
export type RunLogEvent = Static<typeof RunLogEvent>;

const Envelope = Type.Object({
  run: RunId,
  seq: Type.Integer({ minimum: 1 }),
  wallTime: Type.Number(),
  monotonicTime: Type.Number(),
  historyGap: Type.Optional(Type.Literal(true)),
});

/** A line of the log. Not strict: a reader ignores fields it does not know, so an older viewer reads a newer log. */
export const RunLogRecord = Type.Intersect([Envelope, RunLogEvent]);
export type RunLogRecord = Static<typeof RunLogRecord>;
