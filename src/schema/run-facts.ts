// What the journal records. Field meanings are fixed: recovery (ticket 04) reads them back.
import { Type, type Static } from "typebox";
import { AgentType, Assignment } from "./assignment.ts";
import { CheckResult } from "./check-result.ts";
import { Claim } from "./claim.ts";
import { RunId } from "./run-id.ts";
import { Usage } from "./usage.ts";

const strict = { additionalProperties: false };

/** Enough to tell a process from a later one with the same pid (Linux; null where /proc is missing). */
export const ProcessIdentity = Type.Object(
  {
    pid: Type.Integer(),
    /** Clock ticks after boot at which the process started. */
    startTicks: Type.Union([Type.String(), Type.Null()]),
    bootId: Type.Union([Type.String(), Type.Null()]),
  },
  strict,
);
export type ProcessIdentity = Static<typeof ProcessIdentity>;

export const Ending = Type.Object(
  {
    state: Type.Enum(["done", "unverified", "blocked", "failed", "cancelled", "timed_out", "crashed", "interrupted"]),
    /** Why, when the state alone does not say. */
    reason: Type.Optional(Type.String()),
  },
  strict,
);
export type Ending = Static<typeof Ending>;

/** Why a run's private assignment file is still there: the code of the system's error, which holds no text of the assignment. */
export const PrivateFileRemovalFailure = Type.Object({ code: Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,63}$" }) }, strict);
export type PrivateFileRemovalFailure = Static<typeof PrivateFileRemovalFailure>;

const run = RunId;
export const RunFact = Type.Union([
  Type.Object({ type: Type.Literal("run_accepted"), run, assignment: Assignment, agent: AgentType, tree: Type.Optional(Type.String()), resumes: Type.Optional(run),
    /** Present when the caller resumed from a tree that matches none of the saved ones; holds the saved trees it replaced. */
    changedTreeAccepted: Type.Optional(Type.Object({ saved: Type.Array(Type.String()) }, strict)) }, strict),
  /** The run waits for a slot under the live-run limit. Holds nothing of the assignment. */
  Type.Object({ type: Type.Literal("run_queued"), run }, strict),
  /** A queued run took its slot; its child starts next. */
  Type.Object({ type: Type.Literal("run_dequeued"), run }, strict),
  Type.Object({ type: Type.Literal("child_started"), run, process: ProcessIdentity }, strict),
  Type.Object({ type: Type.Literal("clock_jump"), run, suspendedMs: Type.Integer({ minimum: 1 }) }, strict),
  Type.Object({ type: Type.Literal("containment_refused"), run, reason: Type.String() }, strict),
  Type.Object({ type: Type.Literal("uncontained_allowed"), run, reason: Type.String() }, strict),
  /** Child text is retained as evidence data; it is never interpreted as supervisor instructions. */
  Type.Object({ type: Type.Literal("claimed"), run, claim: Claim }, strict),
  Type.Object({ type: Type.Literal("checked"), run, check: CheckResult }, strict),
  Type.Object(
    {
      type: Type.Literal("run_ended"),
      run,
      ending: Ending,
      usage: Type.Optional(Usage),
      /** Part of this fact, so that no crash can keep the ending and lose it. Absent if the file was removed, or never made. */
      privateFileRemovalFailure: Type.Optional(PrivateFileRemovalFailure),
    },
    strict,
  ),
  Type.Object({ type: Type.Literal("event_refused"), run, event: Type.String(), phase: Type.String() }, strict),
]);
export type RunFact = Static<typeof RunFact>;

export const SupervisorFact = Type.Union([
  Type.Object({ type: Type.Literal("supervisor_opened"), format: Type.Literal(1), process: ProcessIdentity }, strict),
  Type.Object({ type: Type.Literal("supervisor_closed") }, strict),
  /** A viewer pane could not be opened, closed or swept, or panes were asked for and none can be shown. Never changes a run. */
  Type.Object({ type: Type.Literal("pane_note"), run: Type.Optional(run), backend: Type.String(), reason: Type.String() }, strict),
  /** Checks run without memory and task caps, because no systemd user scope could be made. */
  Type.Object({ type: Type.Literal("check_limits_note"), reason: Type.String() }, strict),
  Type.Object({ type: Type.Literal("writer_queued"), writer: Type.String({ minLength: 1 }), diskBytes: Type.Integer({ minimum: 0 }), resources: Type.Array(Type.String()) }, strict),
  Type.Object({ type: Type.Literal("writer_copy_planned"), writer: Type.String({ minLength: 1 }), repository: Type.String(), directory: Type.String(), base: Type.String() }, strict),
  Type.Object({ type: Type.Literal("writer_copy_created"), writer: Type.String({ minLength: 1 }), repository: Type.String(), directory: Type.String(), base: Type.String() }, strict),
  Type.Object({ type: Type.Literal("writer_lease_acquired"), writer: Type.String({ minLength: 1 }), resources: Type.Array(Type.String()) }, strict),
  Type.Object({ type: Type.Literal("writer_integration_started"), writer: Type.String({ minLength: 1 }), branch: Type.String(), directories: Type.Array(Type.String()) }, strict),
  Type.Object({ type: Type.Literal("writer_integration_checked"), writer: Type.String({ minLength: 1 }), branch: Type.String(), commit: Type.String() }, strict),
  Type.Object({ type: Type.Literal("writer_lease_released"), writer: Type.String({ minLength: 1 }), recovered: Type.Optional(Type.Boolean()) }, strict),
  Type.Object({ type: Type.Literal("writer_ended"), writer: Type.String({ minLength: 1 }), state: Type.Enum(["done", "failed", "cancelled", "interrupted"]) }, strict),
]);
export type SupervisorFact = Static<typeof SupervisorFact>;
