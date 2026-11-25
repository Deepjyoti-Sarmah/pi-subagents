import assert from "node:assert/strict";
import test from "node:test";
import { createLab, until } from "./support/lab.ts";

function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; run(): void }>();
  return {
    now: () => now,
    schedule(delayMs: number, run: () => void) {
      const id = ++nextId;
      timers.set(id, { at: now + delayMs, run });
      return { cancel: () => void timers.delete(id) };
    },
    advance(byMs: number) {
      now += byMs;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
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
