import assert from "node:assert/strict";
import test from "node:test";
import { createLab, sh, within } from "./support/lab.ts";

const GOOD = { status: "done", summary: "really did it", evidence: "ran it" };

for (const [why, bad, complaint] of [
  ["an empty summary", { ...GOOD, summary: "" }, /summary/],
  ["a blank summary", { ...GOOD, summary: " \n\t " }, /summary/],
  ["a missing summary", { status: "done", evidence: "e" }, /summary/],
  ["an unknown status", { ...GOOD, status: "perfect" }, /status/],
  ["a missing evidence", { status: "done", summary: "s" }, /evidence/],
  ["a summary that is not text", { ...GOOD, summary: { a: 1 } }, /summary/],
] as const) {
  test(`finish with ${why} is rejected, the child is told why, and may retry`, async (t) => {
    const lab = await createLab(t, ({ n }) => ({ calls: [["finish", n === 0 ? bad : GOOD]] }));
    const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
    const [run] = await within(lab.supervisor.wait([id]), "wait");
    assert.equal(lab.provider.requests.length, 2);
    const result = lab.provider.requests[1]?.messages.at(-1);
    assert.equal(result?.role, "tool");
    assert.match(JSON.stringify(result?.content), complaint);
    assert.deepEqual(run?.claim, GOOD);
    assert.equal(run?.state, "done");
  });
}

test("a rejected finish is never a claim, even if the child then gives up", async (t) => {
  const lab = await createLab(t, ({ n }) => (n === 0 ? { calls: [["finish", { ...GOOD, summary: " " }]] } : { text: "bye" }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.equal(run?.claim, undefined);
});

test("fields that are not part of a claim are dropped", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { ...GOOD, verified: true }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.deepEqual(run?.claim, GOOD);
});
