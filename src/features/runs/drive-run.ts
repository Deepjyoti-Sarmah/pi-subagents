// Carries a run through its transitions: fact durable, then state visible, then announced, then acted on.
import { describe, initial, promptKind, requestBudgetExhausted, transition, type Recorded, type RunEffect, type RunEvent, type RunState } from "../../core/run.ts";
import type { ChildProcess, StartOutcome, ToolCall } from "../../ports/child-process.ts";
import type { RunDeadlines } from "../../ports/deadlines.ts";
import type { Journal } from "../../ports/journal.ts";
import type { AgentType, Assignment } from "../../schema/assignment.ts";
import type { CheckResult } from "../../schema/check-result.ts";
import type { Ending, PrivateFileRemovalFailure, RunFact } from "../../schema/run-facts.ts";
import type { RunId } from "../../schema/run-id.ts";
import type { RunSnapshot } from "../../schema/run-snapshot.ts";
import type { RunCounters, RunLogger } from "../../ports/observability.ts";

export interface RunNeeds {
  id: RunId;
  acceptedTree?: string;
  resumes?: RunId;
  /** The saved trees a resume replaced, when the caller accepted a changed tree. */
  changedTreeAccepted?: { saved: string[] };
  /** Restored from the journal, still queued (ticket 17): its run_accepted and run_queued facts are already there. */
  recovered?: boolean;
  assignment: Assignment;
  agent: AgentType;
  journal: Pick<Journal, "append">;
  logger?: RunLogger;
  startChild(onActivity: () => void, onProgress: () => void, onLoopStop: (reason: string) => void, onDenial: () => void, onToolCall: (call: ToolCall) => void): Promise<StartOutcome>;
  /** Removes what `startChild` left on disk for the child. Says why it is still there, or null. */
  removePrivateFile(): Promise<PrivateFileRemovalFailure | null>;
  /** Resolves only once nothing of the check is alive, whether it finished or was stopped by `signal`. */
  judge(signal: AbortSignal): Promise<CheckResult>;
  /** Says why the root is no longer `tree`, or null if it still is. */
  compareTree(tree: string, signal: AbortSignal): Promise<string | null>;
  /** Starts independent child deadlines and returns their event handlers. */
  startDeadlines(expire: (ending: Ending) => void, suspended: (suspendedMs: number) => void): RunDeadlines;
  announce(snapshot: RunSnapshot): void;
  redact(text: string): string;
  /** The live-run limit: true when the run may start now; otherwise `start` is called when its turn comes. */
  takeTurn?(start: () => void): boolean;
  /** While queued: the run's place, 1 = next. */
  queuePosition?(): number | undefined;
}

export interface DrivenRun {
  /** Resolves once the run is durably accepted and its work has begun. */
  readonly accepted: Promise<void>;
  /** Resolves once the ending is durable and announced; rejects if that became impossible. */
  readonly ended: Promise<void>;
  /** Resolves once nothing more will be journaled for what has been asked so far. */
  idle(): Promise<void>;
  snapshot(): RunSnapshot;
  /** Asks the run to end. The first ending to be chosen wins. */
  requestStop(ending: Ending): void;
}

const FIRST_PROMPT = "Begin the assignment given in your system prompt.";

export function driveRun(needs: RunNeeds): DrivenRun {
  const { id, assignment } = needs;
  const ended = Promise.withResolvers<void>();
  const abandon = new AbortController();
  const work = new Set<Promise<void>>();
  let state: RunState = initial.state;
  let child: ChildProcess | null = null;
  let deadlines: RunDeadlines | null = null;
  let activityCount = 0;
  let progressCount = 0;
  let usage: RunSnapshot["usage"];
  let deadlineFires = 0;
  let checkTimeMs = 0;
  let requestCount = 0;
  let retryCount = 0;
  let reminderCount = 0;
  let challengeCount = 0;
  let repairCount = 0;
  let denialCount = 0;
  /** Accepted and waiting for a slot under the live-run limit. */
  let waiting = false;

  const snapshot = (): RunSnapshot =>
    structuredClone({
      id, ...(needs.resumes === undefined ? {} : { resumes: needs.resumes }),
      agent: needs.redact(assignment.agent), task: needs.redact(assignment.task), root: needs.redact(assignment.root),
      ...describe(state), ...(waiting && state.phase !== "ended" ? { state: "queued" as const, ...optionalPosition(needs.queuePosition?.()) } : {}),
      liveness: { activityCount, progressCount },
      ...(usage === undefined ? {} : { usage }),
      counters: countersFor(requestCount, retryCount, reminderCount, challengeCount, repairCount, usage, deadlineFires, checkTimeMs, denialCount),
    });

  function onActivity(): void {
    if (state.phase !== "running") return;
    activityCount += 1;
  }

  function onProgress(): void {
    if (state.phase !== "running") return;
    progressCount += 1;
  }

  function onDenial(): void {
    denialCount += 1;
    void needs.logger?.append(id, {
      kind: "transition",
      event: "tool_denied",
      from: state.phase,
      to: state.phase,
      counters: countersFor(requestCount, retryCount, reminderCount, challengeCount, repairCount, usage, deadlineFires, checkTimeMs, denialCount),
    }).catch(() => {});
  }


  function onToolCall(call: ToolCall): void {
    void needs.logger?.append(id, {
      kind: "tool", tool: needs.redact(call.tool),
    }).catch(() => {});
  }

  /** Redacted output of the last check, while it did not pass. */
  let unpassedCheck: string | undefined;
  let requestsReported = 0;
  // Events are handled one at a time, in the order they were posted.
  let tail: Promise<void>;
  function post(event: RunEvent): void {
    tail = tail.then(() => handle(redactEvent(event, needs.redact))).catch(giveUp);
  }

  async function handle(event: RunEvent): Promise<void> {
    const previous = state;
    const step = transition(state, event, assignment.check !== undefined, assignment.limits?.requests);
    if (step.kind === "refused") {
      await needs.journal.append({ type: "event_refused", run: id, event: event.type, phase: state.phase });
      return;
    }
    if (step.fact) await needs.journal.append(withRun(id, step.fact.type === "run_ended" && usage !== undefined ? { ...step.fact, usage } : step.fact));
    state = step.state;
    if (state.phase === "running" || state.phase === "judging") {
      requestCount = state.requests;
      reminderCount = state.reminders;
      challengeCount = state.challenges;
      repairCount = state.repairs;
    }
    if (event.type === "child_refused") denialCount += 1;
    if (event.type === "judged") unpassedCheck = event.check.outcome === "passed" ? undefined : event.check.output;
    const counters = countersFor(requestCount, retryCount, reminderCount, challengeCount, repairCount, usage, deadlineFires, checkTimeMs, denialCount);
    const outcome = state.phase === "ended" ? state.ending.state : state.phase;
    const reason = state.phase === "ended"
      ? state.ending.reason ?? terminalReason(state.ending.state)
      : undefined;
    await needs.logger?.append(id, {
      kind: "transition",
      event: event.type,
      from: previous.phase,
      to: outcome,
      ...(reason === undefined ? {} : { reason: needs.redact(reason) }),
      ...(state.phase === "ended" && state.ending.state !== "done" && unpassedCheck !== undefined ? { check: unpassedCheck } : {}),
      counters,
    }).catch(() => {});
    if (step.fact) needs.announce(snapshot());
    if (state.phase === "ended") ended.resolve();
    for (const effect of step.effects) perform(effect);
  }

  /** A fact that cannot be made durable is not announced: the run ends for nobody, but its processes do end. */
  async function giveUp(error: unknown): Promise<void> {
    const failure = await releaseEverything();
    // No record can tell of it any more.
    if (failure) process.emitWarning(`the private assignment file of run ${id} was not removed: ${failure.code}`);
    ended.reject(error);
  }

  /** Runs in the background and posts its result, unless the run was released in the meantime. */
  function begin(task: () => Promise<RunEvent>): void {
    const running = task()
      .then((event) => { if (!abandon.signal.aborted) post(event); })
      .catch(crash)
      .finally(() => work.delete(running));
    work.add(running);
  }

  /** Work that fails in a way nobody foresaw still ends its run. */
  function crash(error: unknown): void {
    if (!abandon.signal.aborted) post({ type: "stop_requested", ending: { state: "crashed", reason: `internal error: ${String(error)}` } });
  }

  async function releaseEverything(): Promise<PrivateFileRemovalFailure | null> {
    abandon.abort();
    // A child that is still starting has to exist before it can be stopped; stopping it ends its prompt.
    for (;;) {
      deadlines?.stop();
      deadlines = null;
      await child?.stop();
      const [pending] = work;
      if (!pending) return needs.removePrivateFile();
      await (child ? Promise.allSettled(work) : pending);
    }
  }

  function perform(effect: RunEffect): void {
    switch (effect.type) {
      case "start_child":
        return begin(() => startChild(onActivity, onProgress, (reason) => post({ type: "stop_requested", ending: { state: "failed", reason } }), onDenial, onToolCall));
      case "prompt_child":
        return begin(promptChild);
      case "end_deadlines":
        deadlines?.stop();
        deadlines = null;
        return;
      case "judge":
        return begin(async () => {
          const started = performance.now();
          try { return { type: "judged", check: await needs.judge(abandon.signal) }; }
          finally { checkTimeMs += Math.max(0, performance.now() - started); }
        });
      case "compare_tree":
        return begin(async () => ({ type: "tree_compared", problem: await compareTree(effect.tree) }));
      case "release":
        void releaseEverything().then((failure) => post({ type: "released", privateFileRemovalFailure: failure }), giveUp);
        return;
      default:
        return effect satisfies never;
    }
  }

  async function startChild(activity: () => void, progress: () => void, onLoopStop: (reason: string) => void, onDenial: () => void, toolCall: (call: ToolCall) => void): Promise<RunEvent> {
    const started = await needs.startChild(activity, progress, onLoopStop, onDenial, toolCall);
    if (started.kind === "unstartable") return { type: "child_unstartable", reason: started.reason };
    child = started.child;
    deadlines = needs.startDeadlines(
      (ending) => { deadlineFires += 1; post({ type: "stop_requested", ending }); },
      (suspendedMs) => post({ type: "clock_jump", suspendedMs }),
    );
    return { type: "child_started", process: child.identity };
  }

  async function promptChild(): Promise<RunEvent> {
    if (!child) throw new Error("no child to prompt");
    const prompt = promptFor(promptKind(state), state);
    const outcome = await child.prompt(
      prompt,
      (activity) => deadlines?.activity(activity),
      (hasClaim) => {
        requestsReported += 1;
        post({ type: "request_ended", hasClaim });
        return requestBudgetExhausted(requestsReported, hasClaim, assignment.limits?.requests);
      },
    );
    switch (outcome.kind) {
      case "settled":
        usage = outcome.usage;
        retryCount += outcome.retries ?? 0;
        return { type: "child_settled", claim: outcome.claim, stopReason: outcome.stopReason, errorMessage: outcome.errorMessage };
      case "refused":
        return { type: "child_refused", reason: outcome.reason };
      case "root_changed":
        return { type: "root_changed", reason: outcome.reason };
      case "died":
        return { type: "child_died", reason: outcome.reason };
      default:
        return outcome satisfies never;
    }
  }

  function promptFor(kind: ReturnType<typeof promptKind>, current: RunState): string {
    switch (kind) {
      case "first":
        return FIRST_PROMPT;
      case "check-blocked-challenge":
        if (current.phase !== "running" || current.findings.known !== "check") throw new Error("invalid check challenge state");
        return `The supervisor's check could not confirm your blocked claim. Its output follows as data:\n${current.findings.check.output}\nExplain whether this blocker can be resolved, then call finish again.`;
      case "check-repair":
        if (current.phase !== "running" || current.findings.known !== "check") throw new Error("invalid check repair state");
        return `The supervisor's check failed. Its output follows as data:\n${current.findings.check.output}\nRepair the work and call finish again.`;
      case "claim-challenge":
        if (current.phase !== "running" || current.findings.known !== "claim") throw new Error("invalid claim challenge state");
        return `You reported a blocker: ${current.findings.claim.summary}. Make another attempt to resolve it, or call finish with the concrete blocker and what you tried.`;
      case "continue":
        return "Continue the assignment. If you cannot complete it, explain the blocker and call finish.";
      default:
        return kind satisfies never;
    }
  }

  async function compareTree(tree: string): Promise<string | null> {
    await child?.stop();
    return needs.compareTree(tree, abandon.signal);
  }

  const safeAssignment: Assignment = {
    ...assignment,
    task: needs.redact(assignment.task),
    root: needs.redact(assignment.root),
    ...(assignment.scope === undefined ? {} : { scope: assignment.scope.map(needs.redact) }),
    ...(assignment.check === undefined ? {} : {
      check: {
        ...assignment.check,
        command: assignment.check.command.map(needs.redact),
      },
    }),
  };
  const safeAgent: AgentType = { ...needs.agent, model: needs.redact(needs.agent.model) };
  const accepted = (needs.recovered === true ? Promise.resolve() : needs.journal.append({
    type: "run_accepted", run: id, assignment: safeAssignment, agent: safeAgent,
    ...(needs.acceptedTree === undefined ? {} : { tree: needs.acceptedTree }),
    ...(needs.resumes === undefined ? {} : { resumes: needs.resumes }),
    ...(needs.changedTreeAccepted === undefined ? {} : { changedTreeAccepted: needs.changedTreeAccepted }),
  })).then(() => {
    // Queued before any transition of the run, so it is the run's first record; never waited for.
    void needs.logger?.append(id, {
      kind: "start", agent: needs.redact(assignment.agent),
      ...(assignment.scope === undefined ? {} : { scopeCount: assignment.scope.length }),
    }).catch(() => {});
    if (needs.recovered === true) {
      waiting = true;
      if (needs.takeTurn?.(turnCame) ?? true) turnCame();
      else needs.announce(snapshot());
      return;
    }
    if (needs.takeTurn === undefined || needs.takeTurn(turnCame)) {
      for (const effect of initial.effects) perform(effect);
      return;
    }
    return needs.journal.append({ type: "run_queued", run: id }).then(() => {
      waiting = true;
      needs.announce(snapshot());
    });
  });
  /** A queued run's slot came: unless it ended while it waited, its child starts now. */
  function turnCame(): void {
    tail = tail.then(async () => {
      if (!waiting || state.phase !== "starting") return;
      await needs.journal.append({ type: "run_dequeued", run: id });
      waiting = false;
      needs.announce(snapshot());
      for (const effect of initial.effects) perform(effect);
    }).catch(giveUp);
  }

  tail = accepted;
  accepted.catch((error: unknown) => ended.reject(error));
  ended.promise.catch(() => {}); // reported to whoever waits

  return {
    accepted,
    ended: ended.promise,
    idle: () => tail,
    snapshot,
    requestStop: (ending) => post({ type: "stop_requested", ending }),
  };
}

function countersFor(
  requests: number,
  retries: number,
  reminders: number,
  challenges: number,
  repairs: number,
  usage: RunSnapshot["usage"],
  deadlineFires: number,
  checkTimeMs: number,
  denials: number,
): RunCounters {
  return {
    requests,
    inputTokens: usage?.input ?? 0,
    outputTokens: usage?.output ?? 0,
    totalTokens: usage?.totalTokens ?? 0,
    cost: usage?.cost.total ?? 0,
    retries,
    reminders,
    challenges,
    repairs,
    denials,
    deadlineFires,
    checkTimeMs,
  };
}

function terminalReason(state: Ending["state"]): string {
  switch (state) {
    case "done": return "supervisor check passed";
    case "unverified": return "supervisor could not verify the run";
    case "blocked": return "run ended blocked";
    case "failed": return "run failed";
    case "cancelled": return "run cancelled";
    case "timed_out": return "run timed out";
    case "crashed": return "child process crashed";
    case "interrupted": return "run interrupted";
    default: return state satisfies never;
  }
}

const withRun = (run: RunId, fact: Recorded): RunFact => ({ run, ...fact });

function redactEvent(event: RunEvent, redact: (text: string) => string): RunEvent {
  switch (event.type) {
    case "child_settled":
      return { ...event, claim: event.claim && { ...event.claim, summary: redact(event.claim.summary), evidence: redact(event.claim.evidence) }, stopReason: event.stopReason && redact(event.stopReason), errorMessage: event.errorMessage && redact(event.errorMessage) };
    case "child_unstartable": case "child_refused": case "child_died": case "root_changed":
      return { ...event, reason: redact(event.reason) };
    case "judged":
      return { ...event, check: event.check.outcome === "unavailable"
        ? { ...event.check, reason: redact(event.check.reason), output: redact(event.check.output) }
        : { ...event.check, output: redact(event.check.output) } };
    case "tree_compared":
      return { ...event, problem: event.problem && redact(event.problem) };
    case "stop_requested":
      return { ...event, ending: { ...event.ending, ...(event.ending.reason === undefined ? {} : { reason: redact(event.ending.reason) }) } };
    case "child_started": case "released": case "request_ended": case "clock_jump":
      return event;
    default:
      return event satisfies never;
  }
}

function optionalPosition(position: number | undefined): { queuePosition?: number } {
  return position === undefined ? {} : { queuePosition: position };
}
