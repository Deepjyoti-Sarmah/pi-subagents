import assert from "node:assert/strict";
import fs from "node:fs";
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
  assert.equal(run?.state, "unverified", JSON.stringify(run));
  assert.equal(run?.claim?.status, "done");
});

test("a checked assignment reuses its result while the checked tree is unchanged", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const assignment = lab.assignment({ check: { command: ["true"] } });
  const first = await lab.supervisor.spawn(assignment);
  const [finished] = await within(lab.supervisor.wait([first.id]), "wait");
  assert.equal(finished?.state, "done");
  const second = await lab.supervisor.spawn(assignment);
  assert.deepEqual(second, { id: first.id, reused: true });
  assert.equal(lab.provider.requests.length, 2);
  fs.writeFileSync(`${lab.root}/a.txt`, "changed outside the run");
  const changedTree = await lab.supervisor.spawn(assignment);
  assert.notEqual(changedTree.id, first.id);
  assert.equal(changedTree.reused, false);
  await within(lab.supervisor.wait([changedTree.id]), "wait after tree change");
  const forced = await lab.supervisor.spawn(assignment, { force: true });
  assert.notEqual(forced.id, changedTree.id);
  assert.equal(forced.reused, false);
  await within(lab.supervisor.wait([forced.id]), "wait after force");
  const changedCheck = await lab.supervisor.spawn(lab.assignment({ check: { command: ["true"], timeoutMs: 5000 } }));
  assert.notEqual(changedCheck.id, forced.id);
  assert.equal(changedCheck.reused, false);
  await within(lab.supervisor.wait([changedCheck.id]), "wait after check change");
  const changedLimits = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 20_000 } }));
  assert.notEqual(changedLimits.id, changedCheck.id);
  assert.equal(changedLimits.reused, false);
  await within(lab.supervisor.wait([changedLimits.id]), "wait after limit change");
});

test("a failed checked assignment is not reused as a result", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const assignment = lab.assignment({ check: { command: ["false"] } });
  const first = await lab.supervisor.spawn(assignment);
  const [failed] = await within(lab.supervisor.wait([first.id]), "first failed check");
  assert.equal(failed?.state, "failed");
  const second = await lab.supervisor.spawn(assignment);
  assert.notEqual(second.id, first.id);
  assert.equal(second.reused, false);
  await within(lab.supervisor.wait([second.id]), "second failed check");
});

test("snapshot liveness advances while repeated tool results add no progress", async (t) => {
  const lab = await createLab(t, (request) => {
    switch (request.n) {
      case 0: return { calls: [["read", { path: "a.txt" }]] };
      case 1: return { calls: [["write", { path: "a.txt", content: "changed" }]] };
      case 2: case 3: return { calls: [["read", { path: "a.txt" }]] };
      default: return { hang: true };
    }
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(4), "fifth provider request");
  const snapshot = lab.supervisor.check(id);
  assert.ok("liveness" in snapshot, "snapshot exposes separate liveness and progress counts");
  assert.ok(snapshot.liveness.activityCount > snapshot.liveness.progressCount);
  assert.equal(snapshot.liveness.progressCount, 3);
  await lab.supervisor.cancel([id]);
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
