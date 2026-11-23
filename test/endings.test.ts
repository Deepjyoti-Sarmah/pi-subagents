import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, read, sh, within, writeThenFinish, type Lab } from "./support/lab.ts";

const endingsInJournal = (lab: Lab, id: string): string[] =>
  fs.readdirSync(path.join(lab.stateDir, "journal"))
    .flatMap((name) => read(lab.stateDir, "journal", name).split("\n"))
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; run?: string; state?: string })
    .filter((r) => r.type === "run_ended" && r.run === id)
    .map((r) => r.state ?? "");

test("a child that stops without calling finish is failed", async (t) => {
  const lab = await createLab(t, () => ({ text: "all done!" }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /without calling finish/);
});

test("a provider error is failed with the provider's reason", async (t) => {
  const lab = await createLab(t, () => ({ status: 401 }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /injected provider error/);
});

test("a child that dies is crashed", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const [child] = lab.processes();
  assert.ok(child);
  process.kill(child.pid, "SIGKILL");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "crashed");
  assert.match(run?.reason ?? "", /SIGKILL/);
});

test("a run past its wall limit is timed_out and its child is gone", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 2500 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "timed_out");
  assert.match(run?.reason ?? "", /wall limit of 2500 ms/);
  assert.deepEqual(lab.processes(), []);
});

test("the wall limit is the child's: it does not end a check", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("sleep 6.5"), limits: { wallMs: 6000 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
});

test("a blocked claim without more is blocked, never done", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.summary, "no access");
});

test("cancel ends a run as cancelled, exactly once, and returns it ended", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const announced: string[] = [];
  lab.supervisor.subscribe((run) => announced.push(run.state));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const both = await within(Promise.all([lab.supervisor.cancel([id]), lab.supervisor.cancel([id])]), "cancel");
  for (const [run] of both) assert.equal(run?.state, "cancelled");
  assert.deepEqual(lab.processes(), []);
  assert.deepEqual(announced, ["running", "cancelled"]);
  assert.deepEqual(endingsInJournal(lab, id), ["cancelled"]);
});

test("cancelling an ended run changes nothing", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([id]), "wait");
  const [run] = await lab.supervisor.cancel([id]);
  assert.equal(run?.state, "done");
  assert.deepEqual(endingsInJournal(lab, id), ["done"]);
});

test("pi that cannot start is failed with the reason", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), { pi: ["/nonexistent/pi"] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /could not start.*ENOENT/);
});
