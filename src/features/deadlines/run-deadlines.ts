import type { Clock, CancelableTimer } from "../../ports/clock.ts";
import type { ChildActivity } from "../../ports/child-process.ts";
import type { RunDeadlines } from "../../ports/deadlines.ts";
import type { Ending } from "../../schema/run-facts.ts";

export interface DeadlineLimits {
  firstResponseMs: number;
  idleMs: number;
  toolMs: number;
  wallMs: number;
}

export function startRunDeadlines(
  clock: Clock,
  limits: DeadlineLimits,
  expire: (ending: Ending) => void,
): RunDeadlines {
  let responseSeen = false;
  let toolRunning = false;
  let responseTimer: CancelableTimer | null = clock.schedule(limits.firstResponseMs, () =>
    expire(timeout("first-response", limits.firstResponseMs)));
  let idleTimer: CancelableTimer | null = null;
  let toolTimer: CancelableTimer | null = null;
  const wallTimer = clock.schedule(limits.wallMs, () => expire(timeout("wall", limits.wallMs)));

  const clear = (timer: CancelableTimer | null): null => {
    timer?.cancel();
    return null;
  };
  const startIdle = () => {
    idleTimer = clear(idleTimer);
    idleTimer = clock.schedule(limits.idleMs, () => expire(timeout("idle", limits.idleMs)));
  };
  const markResponse = () => {
    if (responseSeen) return;
    responseSeen = true;
    responseTimer = clear(responseTimer);
    startIdle();
  };

  return {
    activity(kind) {
      switch (kind) {
        case "activity":
          markResponse();
          if (!toolRunning) startIdle();
          return;
        case "tool_started":
          markResponse();
          toolRunning = true;
          idleTimer = clear(idleTimer);
          toolTimer = clear(toolTimer);
          toolTimer = clock.schedule(limits.toolMs, () => expire(timeout("tool", limits.toolMs)));
          return;
        case "tool_finished":
          if (!toolRunning) return;
          toolRunning = false;
          toolTimer = clear(toolTimer);
          startIdle();
          return;
        default:
          return kind satisfies never;
      }
    },
    stop() {
      responseTimer = clear(responseTimer);
      idleTimer = clear(idleTimer);
      toolTimer = clear(toolTimer);
      wallTimer.cancel();
    },
  };
}

function timeout(kind: "first-response" | "idle" | "tool" | "wall", ms: number): Ending {
  return { state: "timed_out", reason: `the run exceeded its ${kind} limit of ${ms} ms` };
}
