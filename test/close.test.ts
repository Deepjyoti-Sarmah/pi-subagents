import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, sh, until, within, writeThenFinish } from "./support/lab.ts";

test("close() ends a run whose model is hung and leaves no process behind", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  assert.equal(lab.processes().length, 1);
  await within(lab.supervisor.close(), "close");
  assert.deepEqual(lab.processes(), []);
  assert.equal(lab.supervisor.check(id).state, "cancelled");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.match(run?.reason ?? "", /closed/);
});

test("close() ends a child that does not react to end of input", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const [child] = lab.processes();
  assert.ok(child);
  process.kill(child.pid, "SIGSTOP");
  await within(lab.supervisor.close(), "close");
  assert.deepEqual(lab.processes(), []);
});

test("close() ends a running check and removes its frozen copy", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.mkdirSync(path.join(lab.root, ".control"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("sleep 300 & touch .control/started; wait") }));
  const started = path.join(lab.stateDir, "frozen", id, ".control", "started");
  await until(() => fs.existsSync(started), "check start");
  assert.equal(lab.processes().length, 3); // control: the child, the check and what it started
  await within(lab.supervisor.close(), "close");
  assert.deepEqual(lab.processes(), []);
  assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "frozen")), []);
  assert.equal(lab.supervisor.check(id).state, "cancelled");
});

test("close() racing a spawn leaves no process, and nothing can be spawned afterwards", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const spawned = lab.supervisor.spawn(lab.assignment());
  spawned.catch(() => {});
  await within(lab.supervisor.close(), "close");
  assert.deepEqual(lab.processes(), []);
  await assert.rejects(lab.supervisor.spawn(lab.assignment()), /closed/);
  for (const run of lab.supervisor.list()) assert.equal(run.state, "cancelled");
  await lab.supervisor.close(); // closing twice is closing once
});
