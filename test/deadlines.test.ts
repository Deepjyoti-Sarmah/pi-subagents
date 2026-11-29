import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, read, until } from "./support/lab.ts";
import { journalFile } from "./support/journal.ts";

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
      return { cancel: () => void timers.delete(id) };
    },
    advance(byMs: number) {
      monotonic += byMs;
      boot += byMs;
      flush();
    },
    suspend(byMs: number) {
      boot += byMs;
      flush();
    },
  };
}

test("a first-response deadline expires independently while the provider is waiting", async (t) => {
  const clock = fakeClock();
  const lab = await createLab(t, () => ({ hang: true }), {
    clock,
    deadlines: { firstResponseMs: 120 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 5000 } }));
  await lab.provider.arrived(0);
  clock.advance(120);
  const run = await until(() => {
    const snapshot = lab.supervisor.check(id);
    return snapshot.state === "timed_out" ? snapshot : undefined;
  }, "first-response deadline expiry", 1000);
  assert.match(run.reason ?? "", /first-response/i);
});

test("the total wall deadline expires independently from first response", async (t) => {
  const clock = fakeClock();
  const lab = await createLab(t, () => ({ hang: true }), {
    clock,
    deadlines: { firstResponseMs: 20_000, idleMs: 20_000, toolMs: 20_000, wallMs: 120 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await lab.provider.arrived(0);
  clock.advance(120);
  const run = await until(() => {
    const snapshot = lab.supervisor.check(id);
    return snapshot.state === "timed_out" ? snapshot : undefined;
  }, "wall deadline expiry", 1000);
  assert.match(run.reason ?? "", /wall limit/i);
});

test("streaming model output refreshes idle time while the reply lasts longer than idle", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["read", { path: "a.txt" }]] }
    : { chunks: Array.from({ length: 20 }, () => "a"), intervalMs: 100 }, {
      deadlines: { firstResponseMs: 20_000, idleMs: 500, toolMs: 5000, wallMs: 30_000 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await lab.provider.arrived(1);
  const [run] = await lab.supervisor.wait([id]);
  assert.ok(lab.provider.requests.length >= 2, "positive control: the child streamed its second response");
  assert.equal(run?.state, "failed", "the child was timed out while it continued streaming");
  assert.doesNotMatch(run?.reason ?? "", /idle limit/i, "streaming did not refresh the idle deadline");
});

test("a long tool call gets its own deadline while idle is paused", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["read", { path: "stall.fifo" }]] }
    : { hang: true }, {
      deadlines: { firstResponseMs: 10_000, idleMs: 1000, toolMs: 250, wallMs: 8000 },
    });
  execFileSync("mkfifo", [path.join(lab.root, "stall.fifo")]);
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await lab.supervisor.wait([id]);
  assert.equal(lab.provider.requests.length, 1, "positive control: the model requested the blocking tool");
  assert.equal(run?.state, "timed_out");
  assert.match(run?.reason ?? "", /tool limit/i, "idle expired instead of the tool deadline");
});

test("idle expires after a tool completes and the child stops responding", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { calls: [["read", { path: "a.txt" }]] }
    : { hang: true }, {
      deadlines: { firstResponseMs: 10_000, idleMs: 250, toolMs: 2000, wallMs: 6000 },
    });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await lab.provider.arrived(1);
  const [run] = await lab.supervisor.wait([id]);
  assert.equal(lab.provider.requests.length, 2, "positive control: the completed tool led to another model request");
  assert.equal(run?.state, "timed_out");
  assert.match(run?.reason ?? "", /idle limit/i, "the wrong deadline ended the stalled child");
});

test("overlapping tools keep idle paused until every tool call finishes", async (t) => {
  const pi = fakePi(t, `
    send({ type: "tool_execution_start", toolCallId: "slow", toolName: "read", args: { path: "a.txt" } });
    send({ type: "tool_execution_start", toolCallId: "fast", toolName: "read", args: { path: "a.txt" } });
    setTimeout(() => send({ type: "tool_execution_end", toolCallId: "fast", toolName: "read", result: "a", isError: false }), 20);
    setTimeout(() => send({ type: "tool_execution_end", toolCallId: "slow", toolName: "read", result: "a", isError: false }), 600);
  `);
  const lab = await createLab(t, () => ({ hang: true }), {
    pi,
    deadlines: { firstResponseMs: 5000, idleMs: 100, toolMs: 350, wallMs: 5000 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await lab.supervisor.wait([id]);
  assert.equal(run?.state, "timed_out");
  assert.match(run?.reason ?? "", /tool limit/i, "the fast call restarted idle while the slow call was running");
});

test("suspend time extends active deadlines and is recorded", async (t) => {
  const clock = fakeClock();
  const lab = await createLab(t, () => ({ hang: true }), {
    clock,
    deadlines: { firstResponseMs: 20_000, idleMs: 20_000, toolMs: 20_000, wallMs: 1000 },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await lab.provider.arrived(0);
  clock.suspend(5000);
  await until(
    () => read(journalFile(lab.stateDir)).includes('"type":"clock_jump"'),
    "clock jump was not recorded",
    1000,
  );
  assert.equal(lab.supervisor.check(id).state, "running", "suspend time consumed the wall deadline");
  clock.advance(1000);
  const run = await until(() => {
    const snapshot = lab.supervisor.check(id);
    return snapshot.state === "timed_out" ? snapshot : undefined;
  }, "active wall deadline expiry", 1000);
  assert.match(run.reason ?? "", /wall limit/i);
});
