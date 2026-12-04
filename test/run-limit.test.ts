// Ticket 17: spawns past the live-run limit wait in a queue and start as slots free.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, until, type Lab } from "./support/lab.ts";
import { createSupervisor, type RunId, type RunSnapshot, type Supervisor, type SupervisorOptions } from "../src/supervisor.ts";

/** The clock port's test double, as in test/deadlines.test.ts: TESTING.md allows faking the clock. */
function fakeClock() {
  let monotonic = 0;
  let boot = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  const flush = () => {
    for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at > boot) continue;
      timers.delete(id);
      timer.run();
    }
  };
  return {
    read: () => ({ monotonicMs: monotonic, bootMs: boot }),
    schedule(delayMs: number, run: () => void) {
      const id = ++nextId;
      timers.set(id, { at: boot + delayMs, run });
      // A timer due now fires as soon as the current step yields, as a real one would.
      if (delayMs <= 0) queueMicrotask(flush);
      return { cancel: () => void timers.delete(id) };
    },
    /** Timers set for exactly `delayMs` that have neither fired nor been cancelled. */
    pending: (delayMs: number) => [...timers.values()].filter((timer) => timer.at - boot === delayMs).length,
    advance(byMs: number) {
      monotonic += byMs;
      boot += byMs;
      flush();
    },
  };
}

/** A pi that never answers its prompt: a run stays live until it is stopped. */
const heldPi = (t: TestContext): string[] => fakePi(t, "");

async function heldLab(t: TestContext, overrides: Partial<SupervisorOptions> = {}): Promise<Lab> {
  const lab = await createLab(t, () => ({ hang: true }), { pi: heldPi(t), ...overrides });
  return lab;
}

/** Ends every run of the lab that is still going, so nothing is left held. */
function releaseAll(t: TestContext, lab: Lab, ids: () => RunId[]): void {
  t.after(async () => { await lab.supervisor.cancel(ids()).catch(() => {}); });
}

const stateOf = (lab: Lab, id: RunId): RunSnapshot["state"] => lab.supervisor.check(id).state;
const reach = (lab: Lab, id: RunId, state: RunSnapshot["state"], what: string): Promise<RunSnapshot> =>
  until(() => { const run = lab.supervisor.check(id); return run.state === state ? run : undefined; }, what, 20_000);

test("the live-run limit holds a spawn past it in the queue until a slot frees", { timeout: 60_000 }, async (t) => {
  const lab = await heldLab(t, { limits: { maxLive: 1, memoryFloor: 0 } });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  assert.equal(stateOf(lab, second.id), "queued");
  assert.equal(stateOf(lab, first.id), "running");
  await lab.supervisor.cancel([first.id]);
  await reach(lab, second.id, "running", "the queued run to start once the slot freed");
});

test("queued runs start in the order they were spawned, and report their place", { timeout: 60_000 }, async (t) => {
  const lab = await heldLab(t, { limits: { maxLive: 1, memoryFloor: 0 } });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  const third = await lab.supervisor.spawn(lab.assignment({ task: "third" }));
  spawned.push(third.id);
  assert.equal(lab.supervisor.check(second.id).queuePosition, 1);
  assert.equal(lab.supervisor.check(third.id).queuePosition, 2);
  await lab.supervisor.cancel([first.id]);
  await reach(lab, second.id, "running", "the second run to start first");
  assert.equal(stateOf(lab, third.id), "queued");
  assert.equal(lab.supervisor.check(third.id).queuePosition, 1);
  assert.equal(lab.supervisor.check(second.id).queuePosition, undefined);
  await lab.supervisor.cancel([second.id]);
  await reach(lab, third.id, "running", "the third run to start next");
});

test("cancelling a queued run ends it cancelled without starting a child", { timeout: 60_000 }, async (t) => {
  const lab = await heldLab(t, { limits: { maxLive: 1, memoryFloor: 0 } });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  const third = await lab.supervisor.spawn(lab.assignment({ task: "third" }));
  spawned.push(third.id);
  await lab.supervisor.cancel([second.id]);
  await reach(lab, second.id, "cancelled", "the queued run to end cancelled");
  assert.equal(lab.supervisor.check(third.id).queuePosition, 1);
  await lab.supervisor.cancel([first.id]);
  await reach(lab, third.id, "running", "the run behind the cancelled one to start");
  assert.equal(stateOf(lab, second.id), "cancelled");
  assert.equal(lab.supervisor.check(second.id).counters?.requests ?? 0, 0);
});

test("a queued run's deadline counts from its start, not from its queueing", { timeout: 60_000 }, async (t) => {
  const clock = fakeClock();
  const long = 1_000_000;
  const lab = await heldLab(t, {
    clock,
    limits: { maxLive: 1, memoryFloor: 0 },
    deadlines: { firstResponseMs: long, idleMs: long, toolMs: long, wallMs: long },
  });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second", limits: { wallMs: 1000 } }));
  spawned.push(second.id);
  clock.advance(1500);
  assert.equal(stateOf(lab, second.id), "queued", "the wall deadline ran while the run waited");
  await lab.supervisor.cancel([first.id]);
  await reach(lab, second.id, "running", "the queued run to start");
  clock.advance(600);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(stateOf(lab, second.id), "running", "time spent queued counted against the wall deadline");
  clock.advance(500);
  const ended = await reach(lab, second.id, "timed_out", "the wall deadline to expire 1000 ms after the start");
  assert.match(ended.reason ?? "", /wall/i);
});

test("queueTimeoutMs cancels a run that waits too long, and says so", { timeout: 60_000 }, async (t) => {
  const clock = fakeClock();
  const long = 1_000_000;
  const lab = await heldLab(t, {
    clock,
    limits: { maxLive: 1, memoryFloor: 0, queueTimeoutMs: 2000 },
    deadlines: { firstResponseMs: long, idleMs: long, toolMs: long, wallMs: long },
  });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  await reach(lab, second.id, "queued", "the second run to queue");
  clock.advance(2000);
  const ended = await reach(lab, second.id, "cancelled", "the queue timeout to cancel the waiting run");
  assert.match(ended.reason ?? "", /queue/i);
  assert.match(ended.reason ?? "", /2000 ms/);
  assert.equal(stateOf(lab, first.id), "running", "the queue timeout touched the live run");
});

test("a queue timeout of 0 ms still cancels the queued run, and says so", { timeout: 60_000 }, async (t) => {
  const clock = fakeClock();
  const long = 1_000_000;
  const lab = await heldLab(t, {
    clock,
    limits: { maxLive: 1, memoryFloor: 0, queueTimeoutMs: 0 },
    deadlines: { firstResponseMs: long, idleMs: long, toolMs: long, wallMs: long },
  });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  const ended = await reach(lab, second.id, "cancelled", "the 0 ms queue timeout to cancel the waiting run");
  assert.match(ended.reason ?? "", /queueTimeoutMs \(0 ms\)/);
  assert.equal(stateOf(lab, first.id), "running", "the queue timeout touched the live run");
});

test("cancelling a queued run cancels its queue timeout", { timeout: 60_000 }, async (t) => {
  const clock = fakeClock();
  const long = 1_000_000;
  const queueTimeoutMs = 777_777;
  const lab = await heldLab(t, {
    clock,
    limits: { maxLive: 1, memoryFloor: 0, queueTimeoutMs },
    deadlines: { firstResponseMs: long, idleMs: long, toolMs: long, wallMs: long },
  });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  await reach(lab, second.id, "queued", "the second run to queue");
  assert.equal(clock.pending(queueTimeoutMs), 1, "no queue timeout was set for the waiting run");
  await lab.supervisor.cancel([second.id]);
  await reach(lab, second.id, "cancelled", "the queued run to end cancelled");
  await until(() => clock.pending(queueTimeoutMs) === 0 || undefined, "the ended run's queue timeout to be cancelled", 5_000);
});

test("the memory floor holds starts back", { timeout: 60_000 }, async (t) => {
  // Memory is read for real (TESTING.md fakes only the provider and the clock): a floor of the whole of memory can never be met.
  const lab = await heldLab(t, { limits: { maxLive: 4, memoryFloor: 1 } });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const held = await lab.supervisor.spawn(lab.assignment({ task: "held" }));
  spawned.push(held.id);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.equal(stateOf(lab, held.id), "queued", "a run started with memory below the floor");
  assert.equal(lab.supervisor.check(held.id).queuePosition, 1);
  await lab.supervisor.cancel([held.id]);
  await reach(lab, held.id, "cancelled", "the held run to end cancelled");
});

test("a run still queued at a supervisor restart ends failed instead of running", { timeout: 90_000 }, async (t) => {
  const pi = heldPi(t);
  const limits = { maxLive: 1, memoryFloor: 0 };
  const lab = await createLab(t, () => ({ hang: true }), { pi, limits });
  const spawned: RunId[] = [];
  releaseAll(t, lab, () => spawned);
  const first = await lab.supervisor.spawn(lab.assignment({ task: "first" }));
  spawned.push(first.id);
  await reach(lab, first.id, "running", "the first run to start");
  const second = await lab.supervisor.spawn(lab.assignment({ task: "second" }));
  spawned.push(second.id);
  await reach(lab, second.id, "queued", "the second run to queue");
  // A crash: the journal as it stood with one run live and one queued, without the endings a clean close writes.
  const journalDir = path.join(lab.stateDir, "journal");
  const crashed = path.join(lab.dir, "crashed-journal");
  fs.cpSync(journalDir, crashed, { recursive: true });
  await lab.supervisor.close();
  fs.rmSync(journalDir, { recursive: true, force: true });
  fs.cpSync(crashed, journalDir, { recursive: true });

  let successor: Supervisor | undefined;
  t.after(async () => { await successor?.close(); });
  successor = await createSupervisor({
    stateDir: lab.stateDir,
    agents: { writer: { model: "fake/fake", tools: ["read", "write", "edit", "ls"] } },
    pi,
    limits,
    env: {
      HOME: path.join(lab.dir, "home"), TMPDIR: path.join(lab.dir, "tmp"), PI_CODING_AGENT_DIR: path.join(lab.dir, "agent"),
      PI_OFFLINE: "1", PI_TELEMETRY: "0",
    },
  });
  const restarted = successor;
  const stateAfter = (id: RunId): RunSnapshot["state"] | undefined => restarted.list().find((run) => run.id === id)?.state;
  assert.equal(stateAfter(first.id), "interrupted", "the live run was not ended by the restart");
  // Owner decision 2026-12-04: the journal holds only the redacted assignment, so the run is not started from it.
  const ended = await until(() => restarted.list().find((run) => run.id === second.id && run.state !== "queued"), "the queued run to end after the restart", 20_000);
  assert.equal(ended.state, "failed", "a run queued before the restart was started from the journal");
  assert.match(ended.reason ?? "", /restarted while this run was queued; spawn it again/);
  assert.equal(ended.counters?.requests ?? 0, 0, "the restored queued run made a request");
});
