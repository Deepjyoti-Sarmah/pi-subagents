import assert from "node:assert/strict";
import test from "node:test";
import { createLab, gate, read, within, writeThenFinish } from "./support/lab.ts";

test("spawn resolves before the run ends, and the child really edits a file in its root", async (t) => {
  const hold = gate();
  const lab = await createLab(t, async (request) => {
    if (request.n === 0) await hold.opened;
    return writeThenFinish("good")(request);
  });
  const { id, reused } = await within(lab.supervisor.spawn(lab.assignment()), "spawn");
  // The model has not answered yet, so the run cannot have ended.
  assert.equal(reused, false);
  assert.match(lab.supervisor.check(id).state, /^(starting|running)$/);
  assert.equal(read(lab.root, "a.txt"), "old");
  hold.open();
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(read(lab.root, "a.txt"), "good");
  assert.equal(run?.claim?.summary, "wrote a.txt");
});

test("concurrent identical live assignments reuse the accepted run", async (t) => {
  const hold = gate();
  const lab = await createLab(t, async (request) => {
    await hold.opened;
    return writeThenFinish()(request);
  });
  const [first, second] = await Promise.all([
    lab.supervisor.spawn(lab.assignment()),
    lab.supervisor.spawn(lab.assignment()),
  ]);
  assert.equal(first?.id, second?.id);
  assert.deepEqual([first?.reused, second?.reused].sort(), [false, true]);
  hold.open();
  if (!first) throw new Error("first spawn did not return");
  await within(lab.supervisor.wait([first.id]), "wait");
});

test("with no check, a finished run is unverified", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "unverified");
  assert.equal(run?.claim?.status, "done");
});

test("the child's assignment is in its system prompt, word for word, not in the user prompt", async (t) => {
  const task = 'Change a.txt.\n  Keep "quotes", $dollars and \u2028 exactly.';
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ task }));
  await within(lab.supervisor.wait([id]), "wait");
  const messages = lab.provider.requests[0]?.messages ?? [];
  const holding = messages.filter((m) => m.text.includes(task)).map((m) => m.role);
  assert.deepEqual(holding, ["system"]);
});
