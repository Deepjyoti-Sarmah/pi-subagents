// The life of a run: one pure transition function. Every ending passes through `stopping`, whose only way out
// is proof that nothing of the run is alive, so `ended` implies there is no process left.
import type { CheckResult } from "../schema/check-result.ts";
import type { Claim } from "../schema/claim.ts";
import type { Ending, PrivateFileRemovalFailure, ProcessIdentity } from "../schema/run-facts.ts";
import type { RunSnapshot } from "../schema/run-snapshot.ts";
import { finishRequestAt, hardRequestLimit } from "../schema/request-budget.ts";
import type { Usage } from "../schema/usage.ts";

type Passed = Extract<CheckResult, { outcome: "passed" }>;

/** What has been learned so far. */
type Findings =
  | { known: "nothing" }
  | { known: "claim"; claim: Claim }
  | { known: "check"; claim: Claim; check: CheckResult };

/** Empty if the run's private file is gone. */
type FileRemoval = { privateFileRemovalFailure?: PrivateFileRemovalFailure; usage?: Usage };

export type RunState =
  | { phase: "starting" }
  | { phase: "running"; reminders: number; repairs: number; challenges: number; challengePrompt: boolean; requests: number; forcedFinish: boolean; findings: Findings }
  | { phase: "judging"; claim: Claim; reminders: number; repairs: number; challenges: number; requests: number; forcedFinish: boolean }
  /** The check passed; the root must still be the tree it judged. */
  | { phase: "confirming"; claim: Claim; check: Passed }
  | { phase: "stopping"; from: "starting" | "running" | "judging"; findings: Findings; ending: Ending }
  | { phase: "ended"; findings: Findings; ending: Ending; removal: FileRemoval };

/** Whether the request numbered `requests` (counting from 1) ends the run for its budget. */
export function requestBudgetExhausted(requests: number, hasClaim: boolean, requestBudget?: number): boolean {
  return requestBudget !== undefined && requests >= hardRequestLimit(requestBudget) && !hasClaim;
}

export type PromptKind = "first" | "check-blocked-challenge" | "check-repair" | "claim-challenge" | "continue";

export function promptKind(state: RunState): PromptKind {
  if (state.phase !== "running") return "first";
  if (state.reminders === 0 && state.repairs === 0 && state.challenges === 0) return "first";
  if (state.findings.known === "check") {
    if (state.findings.claim.status === "blocked" && state.challengePrompt) return "check-blocked-challenge";
    return state.findings.claim.status === "done" ? "check-repair" : "continue";
  }
  if (state.findings.known === "claim" && state.challengePrompt) return "claim-challenge";
  return "continue";
}

export type RunEvent =
  | { type: "clock_jump"; suspendedMs: number }
  | { type: "child_started"; process: ProcessIdentity }
  | { type: "child_unstartable"; reason: string }
  | { type: "child_settled"; claim: Claim | null; stopReason: string | null; errorMessage: string | null }
  | { type: "request_ended"; hasClaim: boolean }
  | { type: "child_refused"; reason: string }
  | { type: "child_died"; reason: string }
  | { type: "root_changed"; reason: string }
  | { type: "judged"; check: CheckResult }
  /** `problem`: why the root is no longer the judged tree. */
  | { type: "tree_compared"; problem: string | null }
  | { type: "stop_requested"; ending: Ending }
  /** No process of this run is alive, and what could be removed is. */
  | { type: "released"; privateFileRemovalFailure: PrivateFileRemovalFailure | null };

/** Durable before the new state is visible. The driver adds the run's id. */
export type Recorded =
  | { type: "clock_jump"; suspendedMs: number }
  | { type: "child_started"; process: ProcessIdentity }
  | { type: "claimed"; claim: Claim }
  | { type: "checked"; check: CheckResult }
  | ({ type: "run_ended"; ending: Ending } & FileRemoval);

export type RunEffect =
  | { type: "start_child" }
  | { type: "prompt_child" }
  | { type: "end_deadlines" }
  | { type: "judge" }
  /** Stop the child, so that it cannot change what was judged, then compare the root with `tree`. */
  | { type: "compare_tree"; tree: string }
  /** End everything the run started, then remove its private file, then report `released`. */
  | { type: "release" };

export type Step =
  | { kind: "moved"; state: RunState; fact: Recorded | null; effects: readonly RunEffect[] }
  | { kind: "refused" };

const refused: Step = { kind: "refused" };

export const initial: { state: RunState; effects: readonly RunEffect[] } = {
  state: { phase: "starting" },
  effects: [{ type: "start_child" }],
};

export function transition(state: RunState, event: RunEvent, hasCheck: boolean, requestBudget?: number): Step {
  if (event.type === "clock_jump") {
    switch (state.phase) {
      case "starting": case "running": case "judging": case "confirming":
        return { kind: "moved", state, fact: event, effects: [] };
      case "stopping": case "ended":
        return refused;
      default:
        return state satisfies never;
    }
  }
  return transitionLifecycle(state, event, hasCheck, requestBudget);
}

function transitionLifecycle(state: RunState, event: LifecycleEvent, hasCheck: boolean, requestBudget?: number): Step {
  switch (state.phase) {
    case "starting":
      return fromStarting(event);
    case "running":
      return fromRunning(event, hasCheck, state, requestBudget);
    case "judging":
      return fromJudging(state, event);
    case "confirming":
      return fromConfirming(state.claim, state.check, event);
    case "stopping":
      return event.type === "released" ? ended(state, event.privateFileRemovalFailure) : refused;
    case "ended":
      return refused;
    default:
      return state satisfies never;
  }
}

function ended({ findings, ending }: { findings: Findings; ending: Ending }, failure: PrivateFileRemovalFailure | null): Step {
  const removal = failure ? { privateFileRemovalFailure: failure } : {};
  return {
    kind: "moved",
    state: { phase: "ended", findings, ending, removal },
    fact: { type: "run_ended", ending, ...removal },
    effects: [],
  };
}

type LifecycleEvent = Exclude<RunEvent, { type: "clock_jump" }>;

function fromStarting(event: LifecycleEvent): Step {
  const end = (ending: Ending) => stopping("starting", { known: "nothing" }, ending);
  switch (event.type) {
    case "child_started":
      return {
        kind: "moved",
        state: { phase: "running", reminders: 0, repairs: 0, challenges: 0, challengePrompt: false, requests: 0, forcedFinish: false, findings: { known: "nothing" } },
        fact: { type: "child_started", process: event.process },
        effects: [{ type: "prompt_child" }],
      };
    case "child_unstartable":
      return end({ state: "failed", reason: `the child could not start: ${event.reason}` });
    case "root_changed":
      return end({ state: "unverified", reason: event.reason });
    case "stop_requested":
      return end(event.ending);
    case "child_settled": case "request_ended": case "child_refused": case "child_died": case "judged": case "tree_compared": case "released":
      return refused;
    default:
      return event satisfies never;
  }
}

function fromRunning(event: LifecycleEvent, hasCheck: boolean, running: Extract<RunState, { phase: "running" }>, requestBudget?: number): Step {
  const end = (ending: Ending) => stopping("running", running.findings, ending);
  switch (event.type) {
    case "request_ended": {
      const requests = running.requests + 1;
      const forcedFinish = running.forcedFinish || requestBudget !== undefined && requests >= finishRequestAt(requestBudget);
      if (requestBudgetExhausted(requests, event.hasClaim, requestBudget)) {
        return stopping("running", running.findings, { state: "failed", reason: `the request budget of ${requestBudget} was exhausted` });
      }
      return { kind: "moved", state: { ...running, requests, forcedFinish }, fact: null, effects: [] };
    }
    case "child_settled":
      if (event.claim) return claimed(event.claim, hasCheck, running);
      if (event.stopReason !== "error" && running.reminders < 3) {
        return { kind: "moved", state: { ...running, reminders: running.reminders + 1, challengePrompt: false }, fact: null, effects: [{ type: "prompt_child" }] };
      }
      return end({ state: "failed", reason: whyNoClaim(event) });
    case "child_refused":
      return end({ state: "failed", reason: event.reason });
    case "child_died":
      return end({ state: "crashed", reason: event.reason });
    case "root_changed":
      return end({ state: "unverified", reason: event.reason });
    case "stop_requested":
      return end(event.ending);
    case "child_started": case "child_unstartable": case "judged": case "tree_compared": case "released":
      return refused;
    default:
      return event satisfies never;
  }
}

function claimed(claim: Claim, hasCheck: boolean, running: Extract<RunState, { phase: "running" }>): Step {
  const fact: Recorded = { type: "claimed", claim };
  if (hasCheck) {
    return { kind: "moved", state: { phase: "judging", claim, reminders: running.reminders, repairs: running.repairs, challenges: running.challenges, requests: running.requests, forcedFinish: running.forcedFinish }, fact, effects: [{ type: "end_deadlines" }, { type: "judge" }] };
  }
  if (claim.status === "blocked" && !running.forcedFinish && running.challenges < 2) {
    return {
      kind: "moved",
      state: { ...running, challenges: running.challenges + 1, challengePrompt: true, findings: { known: "claim", claim } },
      fact,
      effects: [{ type: "prompt_child" }],
    };
  }
  const ending: Ending = claim.status === "blocked"
    ? { state: "blocked", reason: claim.summary }
    : { state: "unverified", reason: "no check was given" };
  return stopping("judging", { known: "claim", claim }, ending, fact);
}

function fromJudging(judging: Extract<RunState, { phase: "judging" }>, event: LifecycleEvent): Step {
  const { claim } = judging;
  switch (event.type) {
    case "judged":
      return judged(judging, event.check);
    case "stop_requested":
      return stopping("judging", { known: "claim", claim }, event.ending);
    case "child_started": case "child_unstartable": case "child_settled": case "request_ended": case "child_refused": case "child_died":
    case "root_changed":
    case "tree_compared": case "released":
      return refused;
    default:
      return event satisfies never;
  }
}

function judged(judging: Extract<RunState, { phase: "judging" }>, check: CheckResult): Step {
  const { claim } = judging;
  const fact: Recorded = { type: "checked", check };
  const end = (ending: Ending) => stopping("judging", { known: "check", claim, check }, ending, fact);
  switch (check.outcome) {
    case "passed":
      return {
        kind: "moved",
        state: { phase: "confirming", claim, check },
        fact,
        effects: [{ type: "compare_tree", tree: check.tree }],
      };
    case "failed":
      if (claim.status === "done" && !judging.forcedFinish && judging.repairs < 2) {
        return {
          kind: "moved",
          state: { phase: "running", reminders: judging.reminders, repairs: judging.repairs + 1, challenges: judging.challenges, challengePrompt: false, requests: judging.requests, forcedFinish: judging.forcedFinish, findings: { known: "check", claim, check } },
          fact,
          effects: [{ type: "prompt_child" }],
        };
      }
      if (claim.status === "blocked" && judging.forcedFinish) return end({ state: "blocked", reason: claim.summary });
      if (claim.status === "blocked" && judging.challenges < 2) {
        return {
          kind: "moved",
          state: { phase: "running", reminders: judging.reminders, repairs: judging.repairs, challenges: judging.challenges + 1, challengePrompt: true, requests: judging.requests, forcedFinish: judging.forcedFinish, findings: { known: "check", claim, check } },
          fact,
          effects: [{ type: "prompt_child" }],
        };
      }
      if (claim.status === "blocked") return end({ state: "blocked", reason: claim.summary });
      return end({ state: "failed", reason: "the check failed" });
    case "unavailable":
      return end({ state: "unverified", reason: check.reason });
    default:
      return check satisfies never;
  }
}

function fromConfirming(claim: Claim, check: Passed, event: LifecycleEvent): Step {
  const end = (ending: Ending) => stopping("judging", { known: "check", claim, check }, ending);
  switch (event.type) {
    case "tree_compared":
      return end(event.problem === null ? { state: "done" } : { state: "unverified", reason: event.problem });
    case "stop_requested":
      return end(event.ending);
    case "child_started": case "child_unstartable": case "child_settled": case "request_ended": case "child_refused": case "child_died":
    case "root_changed":
    case "judged": case "released":
      return refused;
    default:
      return event satisfies never;
  }
}

function stopping(
  from: "starting" | "running" | "judging",
  findings: Findings,
  ending: Ending,
  fact: Recorded | null = null,
): Step {
  return { kind: "moved", state: { phase: "stopping", from, findings, ending }, fact, effects: [{ type: "release" }] };
}

function whyNoClaim({ stopReason, errorMessage }: { stopReason: string | null; errorMessage: string | null }): string {
  if (stopReason === "error") return `the model request failed: ${errorMessage ?? "no reason given"}`;
  if (stopReason !== "stop") return `the child's last turn ended with ${stopReason ?? "no answer"}`;
  return "the child ended without calling finish";
}

/** The public view of a state. */
export function describe(state: RunState): Omit<RunSnapshot, "id" | "agent" | "task" | "root" | "liveness"> {
  switch (state.phase) {
    case "starting":
    case "running":
      return { state: state.phase };
    case "judging":
      return { state: "judging", claim: state.claim };
    case "confirming":
      return { state: "judging", claim: state.claim, check: state.check };
    case "stopping":
      return { state: state.from, ...found(state.findings) };
    case "ended":
      return { ...state.ending, ...found(state.findings), ...state.removal };
    default:
      return state satisfies never;
  }
}

function found(findings: Findings): Pick<RunSnapshot, "claim" | "check"> {
  switch (findings.known) {
    case "nothing":
      return {};
    case "claim":
      return { claim: findings.claim };
    case "check":
      return { claim: findings.claim, check: findings.check };
    default:
      return findings satisfies never;
  }
}
