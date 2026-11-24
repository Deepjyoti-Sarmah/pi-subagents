import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AgentType, Assignment } from "../src/supervisor.ts";
import { createLab, read, sh, within, writeThenFinish, type Lab } from "./support/lab.ts";

const REFUSED: [string, (lab: Lab) => Partial<Assignment>, RegExp][] = [
  ["an unknown agent type", () => ({ agent: "wizard" }), /agent type/],
  ["an empty task", () => ({ task: "  " }), /task/],
  ["a root that does not exist", (lab) => ({ root: path.join(lab.dir, "none") }), /root/],
  ["a root that is a file", (lab) => ({ root: path.join(lab.root, "a.txt") }), /root/],
  ["a root that contains the state directory", (lab) => ({ root: lab.dir }), /state directory/],
  ["a scope that leaves the root", () => ({ scope: ["../elsewhere"] }), /scope/],
  ["an empty check command", () => ({ check: { command: [] } }), /check/],
  ["a check timeout that is not a duration", () => ({ check: { command: ["true"], timeoutMs: 0 } }), /timeoutMs/],
  ["a wall limit that a timer cannot hold", () => ({ limits: { wallMs: 2 ** 31 } }), /wallMs/],
];
for (const [why, bad, complaint] of REFUSED) {
  test(`spawn refuses ${why}, and starts nothing`, async (t) => {
    const lab = await createLab(t, () => ({ hang: true }));
    await assert.rejects(lab.supervisor.spawn(lab.assignment(bad(lab))), complaint);
    assert.deepEqual(lab.supervisor.list(), []);
    assert.deepEqual(lab.processes(), []);
  });
}

test("an agent type with a tool the supervisor does not know is refused", async (t) => {
  const shell: AgentType = { model: "fake/fake", tools: ["read"] };
  Reflect.set(shell, "tools", ["bash"]); // as a caller without types could
  await assert.rejects(createLab(t, () => ({ hang: true }), { agents: { shell } }), /bash/);
});

test("a root named through a symlink is guarded by its real path", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const link = path.join(lab.dir, "link");
  fs.symlinkSync(lab.root, link);
  const { id } = await lab.supervisor.spawn(lab.assignment({ root: link, check: sh("cat a.txt") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.root, lab.root);
});

test("wait gives up at its own deadline or signal without touching the run", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id], { timeoutMs: 100 }), "wait");
  assert.match(run?.state ?? "", /^(starting|running)$/);
  await assert.rejects(lab.supervisor.wait([id], { signal: AbortSignal.abort(new Error("enough")) }), /enough/);
  await within(lab.provider.arrived(0), "the run carries on");
});

test("a run id nobody was given is an error everywhere", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const other = await createLab(t, () => ({ hang: true }));
  const { id: stranger } = await other.supervisor.spawn(other.assignment());
  assert.equal(other.supervisor.check(stranger).id, stranger);
  assert.throws(() => lab.supervisor.check(stranger), /unknown run/);
  await assert.rejects(lab.supervisor.wait([stranger]), /unknown run/);
  await assert.rejects(lab.supervisor.cancel([stranger]), /unknown run/);
});

test("two runs are independent, and their checks run one at a time", async (t) => {
  const lab = await createLab(t, (request) => {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    return writeThenFinish("good")({ ...request, n: turn });
  });
  const second = path.join(lab.dir, "second");
  fs.mkdirSync(second);
  const lock = path.join(lab.dir, "lock");
  const check = sh(`mkdir ${lock} || exit 1; sleep 0.7; rmdir ${lock}`);
  const ids = await Promise.all(
    [lab.root, second].map(async (root) => (await lab.supervisor.spawn(lab.assignment({ root, check }))).id),
  );
  const runs = await within(lab.supervisor.wait(ids), "wait");
  assert.deepEqual(runs.map((r) => r.state), ["done", "done"]);
  assert.deepEqual(runs.map((r) => r.root), [lab.root, second]);
  assert.equal(read(second, "a.txt"), "good");
});

test("snapshots are copies, and a listener that throws or unsubscribes harms nobody", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const heard: string[] = [];
  lab.supervisor.subscribe(() => { throw new Error("bad listener"); });
  const unsubscribe = lab.supervisor.subscribe(() => assert.fail("unsubscribed"));
  unsubscribe();
  lab.supervisor.subscribe((run) => { heard.push(run.state); run.state = "done"; });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "wait");
  assert.deepEqual(heard, ["running", "judging", "unverified"]);
  assert.equal(lab.supervisor.check(id).state, "unverified");
});
