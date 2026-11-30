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

test("a checked result is not reused when any limit or the minimum test count differs", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const check = { command: ["true"] };
  const first = await lab.supervisor.spawn(lab.assignment({ check }));
  await within(lab.supervisor.wait([first.id]), "first");
  const variants = [
    { limits: { requests: 7 } }, { limits: { idleMs: 30_000 } }, { limits: { toolMs: 30_000 } },
    { limits: { firstResponseMs: 30_000 } }, { check: { ...check, minTests: 0 } },
  ];
  for (const extra of variants) {
    const next = await lab.supervisor.spawn(lab.assignment({ check, ...extra }));
    assert.equal(next.reused, false, `reused despite ${JSON.stringify(extra)}`);
    await within(lab.supervisor.wait([next.id]), `wait ${JSON.stringify(extra)}`);
  }
});

test("concurrent live assignments that name the same root another way reuse one run", async (t) => {
  const hold = gate();
  const lab = await createLab(t, async (request) => {
    await hold.opened;
    return writeThenFinish()(request);
  });
  const [first, second] = await Promise.all([
    lab.supervisor.spawn(lab.assignment()),
    lab.supervisor.spawn(lab.assignment({ root: `${lab.root}/./` })),
  ]);
  hold.open();
  await within(lab.supervisor.wait([first.id, second.id]), "wait");
  assert.equal(second.id, first.id);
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

test("identical tool observations warn on repeats three and five", async (t) => {
  const lab = await createLab(t, (request) => request.n === 5 ? { hang: true } : {
    calls: [["write", request.n % 2 === 0 ? { path: "a.txt", content: "same" } : { content: "same", path: "a.txt" }]],
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const sixth = await within(lab.provider.arrived(5), "sixth provider request");
  assert.equal(lab.supervisor.check(id).liveness.progressCount, 1);
  const messages = (index: number): string => JSON.stringify(lab.provider.requests[index]?.messages ?? []);
  assert.doesNotMatch(messages(2), /identical tool call|repeating this tool/i);
  assert.match(messages(3), /identical tool call|repeating this tool/i);
  assert.match(JSON.stringify(sixth.messages), /identical tool call|repeating this tool/i);
  await lab.supervisor.cancel([id]);
});

test("eight identical completed tool observations stop the child request loop", async (t) => {
  const lab = await createLab(t, (request) => request.n >= 8 ? { hang: true } : { calls: [["read", { path: "a.txt" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id], { timeoutMs: 30_000 }), "repeat stop");
  assert.equal(run?.state, "failed", JSON.stringify(run));
  assert.match(run?.reason ?? "", /repeat|loop/i);
  assert.ok(lab.provider.requests.length <= 8, `loop continued for ${lab.provider.requests.length} requests`);
});

test("an A-B-A-B tool cycle stops while A-B-A-C stays live", async (t) => {
  const cycle = await createLab(t, (request) => {
    const path = ["a.txt", "b.txt", "a.txt", "b.txt"][request.n];
    return path === undefined ? { hang: true } : { calls: [["read", { path }]] };
  });
  fs.writeFileSync(`${cycle.root}/b.txt`, "b");
  const { id } = await cycle.supervisor.spawn(cycle.assignment());
  const [stopped] = await within(cycle.supervisor.wait([id], { timeoutMs: 30_000 }), "cycle stop");
  assert.equal(stopped?.state, "failed", JSON.stringify(stopped));
  assert.match(stopped?.reason ?? "", /cycle|alternat/i);

  const control = await createLab(t, (request) => {
    const path = ["a.txt", "b.txt", "a.txt", "c.txt"][request.n];
    return path === undefined ? { hang: true } : { calls: [["read", { path }]] };
  });
  fs.writeFileSync(`${control.root}/b.txt`, "b");
  fs.writeFileSync(`${control.root}/c.txt`, "c");
  const live = await control.supervisor.spawn(control.assignment());
  await within(control.provider.arrived(4), "non-cycle follow-up request");
  assert.equal(control.supervisor.check(live.id).state, "running");
  await control.supervisor.cancel([live.id]);
});

test("changed results for the same tool and arguments count as progress", async (t) => {
  const lab = await createLab(t, (request) => {
    fs.writeFileSync(`${lab.root}/a.txt`, `poll ${request.n}`);
    return request.n === 4 ? { hang: true } : { calls: [["read", { path: "a.txt" }]] };
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(4), "fifth polling request");
  const snapshot = lab.supervisor.check(id);
  assert.equal(snapshot.state, "running");
  assert.equal(snapshot.liveness.progressCount, 4);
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
