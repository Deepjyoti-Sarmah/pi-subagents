// Ticket 17: spawns past the live-run limit wait in a queue and start as slots free.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, until, type Lab } from "./support/lab.ts";
import type { RunId, RunSnapshot, SupervisorOptions } from "../src/supervisor.ts";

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
