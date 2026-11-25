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

interface ClockReading {
  monotonicMs: number;
  bootMs: number;
}

interface ClockProgress {
  previous: ClockReading;
}

const SUSPEND_POLL_MS = 250;
// /proc/uptime has centisecond resolution; smaller deltas are sampling noise.
const SUSPEND_NOISE_MS = 20;

export function startRunDeadlines(
  clock: Clock,
  limits: DeadlineLimits,
  expire: (ending: Ending) => void,
  suspended: (suspendedMs: number) => void,
): RunDeadlines {
  const progress = { previous: clock.read() };
  let responseSeen = false;
  let toolRunning = false;
  let stopped = false;
  let responseTimer: CancelableTimer | null = startDeadline(clock, progress, suspended, "first-response", limits.firstResponseMs, expire);
  let idleTimer: CancelableTimer | null = null;
  let toolTimer: CancelableTimer | null = null;
  const wallTimer = startDeadline(clock, progress, suspended, "wall", limits.wallMs, expire);
  let suspendTimer: CancelableTimer;

  const pollSuspend = () => {
    if (stopped) return;
    recordClockJump(clock, progress, suspended);
    suspendTimer = clock.schedule(SUSPEND_POLL_MS, pollSuspend);
  };
  suspendTimer = clock.schedule(SUSPEND_POLL_MS, pollSuspend);

  const clear = (timer: CancelableTimer | null): null => {
    timer?.cancel();
    return null;
  };
  const startIdle = () => {
    idleTimer = clear(idleTimer);
    idleTimer = startDeadline(clock, progress, suspended, "idle", limits.idleMs, expire);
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
          toolTimer = startDeadline(clock, progress, suspended, "tool", limits.toolMs, expire);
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
      stopped = true;
      responseTimer = clear(responseTimer);
      idleTimer = clear(idleTimer);
      toolTimer = clear(toolTimer);
      wallTimer.cancel();
      suspendTimer.cancel();
    },
  };
}

function startDeadline(
  clock: Clock,
  progress: ClockProgress,
  suspended: (suspendedMs: number) => void,
  kind: "first-response" | "idle" | "tool" | "wall",
  durationMs: number,
  expire: (ending: Ending) => void,
): CancelableTimer {
  const dueAt = clock.read().monotonicMs + durationMs;
  let cancelled = false;
  let timer: CancelableTimer;
  const check = () => {
    if (cancelled) return;
    const reading = clock.read();
    recordClockJumpAt(reading, progress, suspended);
    const remaining = dueAt - reading.monotonicMs;
    if (remaining > 0) {
      timer = clock.schedule(remaining, check);
      return;
    }
    cancelled = true;
    expire(timeout(kind, durationMs));
  };
  timer = clock.schedule(durationMs, check);
  return {
    cancel() {
      cancelled = true;
      timer.cancel();
    },
  };
}

function recordClockJump(clock: Clock, progress: ClockProgress, suspended: (suspendedMs: number) => void): void {
  recordClockJumpAt(clock.read(), progress, suspended);
}

function recordClockJumpAt(reading: ClockReading, progress: ClockProgress, suspended: (suspendedMs: number) => void): void {
  const monotonicElapsed = reading.monotonicMs - progress.previous.monotonicMs;
  const bootElapsed = reading.bootMs - progress.previous.bootMs;
  const suspendedMs = Math.round(bootElapsed - monotonicElapsed);
  progress.previous = reading;
  if (suspendedMs > SUSPEND_NOISE_MS) suspended(suspendedMs);
}

function timeout(kind: "first-response" | "idle" | "tool" | "wall", ms: number): Ending {
  return { state: "timed_out", reason: `the run exceeded its ${kind} limit of ${ms} ms` };
}
