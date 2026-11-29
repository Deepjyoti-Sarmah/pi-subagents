// Alone in its file: it limits the size of files this whole process may write.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, read, sh, until, within, writeThenFinish } from "./support/lab.ts";

const limitFileSize = (bytes: number | "unlimited") =>
  execFileSync("prlimit", ["--pid", String(process.pid), `--fsize=${bytes}:`]);

test("if the journal cannot be written, nobody is told the run ended, and nothing follows the torn record", async (t) => {
  const failOnUnhandledRejection = (reason: unknown): void => {
    assert.fail(`journal failure generated an unhandled rejection: ${String(reason)}`);
  };
  process.on("unhandledRejection", failOnUnhandledRejection);
  t.after(() => process.off("unhandledRejection", failOnUnhandledRejection));
  const lab = await createLab(t, writeThenFinish("good"));
  const journal = path.join(lab.stateDir, "journal", "000001.jsonl");
  const heard: string[] = [];
  lab.supervisor.subscribe((run) => heard.push(run.state));
  const { id } = await lab.supervisor.spawn(
    lab.assignment({ check: sh(`touch started; until [ -e go ]; do sleep 0.02; done`) }),
  );
  const frozen = path.join(lab.stateDir, "frozen", id);
  const started = path.join(frozen, "started");
  const go = path.join(frozen, "go");
  await until(() => fs.existsSync(started), "check start");
  const before = fs.statSync(journal).size;
  t.after(() => limitFileSize("unlimited"));
  limitFileSize(before + 10); // a real write error from the kernel, part way into the next record
  fs.writeFileSync(go, "");
  await within(assert.rejects(lab.supervisor.wait([id]), /journal/), "wait");
  limitFileSize("unlimited");
  assert.deepEqual(heard, ["running", "judging"]);
  assert.equal(lab.supervisor.check(id).state, "judging");
  assert.deepEqual(lab.processes(), []);
  await assert.rejects(lab.supervisor.spawn(lab.assignment()), /journal/);
  await within(lab.supervisor.close(), "close");
  assert.equal(read(journal).length, before + 10);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("if the journal cannot be written, a private file that was not removed is warned of, by run and code only", async (t) => {
  const warned: string[] = [];
  const onWarning = (warning: Error): void => { if (/was not removed/.test(warning.message)) warned.push(warning.message); };
  process.on("warning", onWarning);
  t.after(() => process.off("warning", onWarning));
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const assignments = path.join(lab.stateDir, "assignments");
  fs.renameSync(assignments, `${assignments}-displaced`);
  fs.writeFileSync(assignments, "not a directory");
  t.after(() => limitFileSize("unlimited"));
  limitFileSize(fs.statSync(path.join(lab.stateDir, "journal", "000001.jsonl")).size + 10);
  await within(assert.rejects(lab.supervisor.cancel([id]), /journal/), "cancel");
  limitFileSize("unlimited");
  await new Promise((resolve) => setImmediate(resolve)); // a warning is told of after what emitted it
  assert.deepEqual(warned, [`the private assignment file of run ${id} was not removed: ENOTDIR`], "nobody was told that the private file was not removed");
  assert.deepEqual(lab.processes(), []);
});
