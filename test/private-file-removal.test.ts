// A private assignment file that cannot be removed: the run ends as it would have, and tells of it.
import assert from "node:assert/strict";
import fs from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import type { RunSnapshot } from "../src/supervisor.ts";
import { durability } from "./support/durability.ts";
import { journalFile, parseLines, type Line } from "./support/journal.ts";
import { createLab, gate, read, sh, within, type Lab } from "./support/lab.ts";

const MARK = "xyzzyMARK";
const UNTOLD = "the result does not tell that the private file was not removed";
const UNRECORDED = "the journal does not tell that the private file was not removed";

/** The only file in `assignments`, which is what the child was given. */
function privateFile(stateDir: string): string {
  const dir = path.join(stateDir, "assignments");
  const [name, ...others] = fs.readdirSync(dir);
  assert.ok(name !== undefined && others.length === 0, "expected exactly one private file");
  const file = path.join(dir, name);
  assert.ok(read(file).includes(MARK), "the private file does not hold the task");
  return file;
}

/** From now on the file cannot be removed as a file: a directory is in its place. */
function replaceByDirectory(file: string): void {
  fs.rmSync(file);
  fs.mkdirSync(file);
}

const endingRecords = (text: string, id: string): Line[] =>
  parseLines(text).filter((line) => line.run === id && line.type === "run_ended");

async function runToEnd(lab: Lab): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.ok(run);
  return run;
}

function assertTold(lab: Lab, run: RunSnapshot, code: string): void {
  assert.deepEqual(run.privateFileRemovalFailure, { code }, UNTOLD);
  const records = endingRecords(read(journalFile(lab.stateDir)), run.id);
  assert.deepEqual(records.map((record) => record.privateFileRemovalFailure), [{ code }], UNRECORDED);
  assert.deepEqual(records[0]?.ending, run.reason === undefined ? { state: run.state } : { state: run.state, reason: run.reason });
}

const VERDICTS: [string, string, RunSnapshot["state"], string | undefined][] = [
  ["passes", "true", "done", undefined],
  ["fails", "false", "failed", "the check failed"],
];
for (const [what, script, state, reason] of VERDICTS) {
  test(`a run whose check ${what} ends as ${state} though its private file was not removed, and whoever learns of the end learns of that`, async (t) => {
    const asked = gate();
    const lab = await createLab(t, async ({ n }) => {
      if (n === 1) await asked.opened;
      return { calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] };
    });
    const clean = await runToEnd(lab);
    assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "assignments")), [], "a removable file is removed"); // control

    const heard: { state: string; told: unknown; durable: unknown[] }[] = [];
    const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK, check: sh(script) }));
    lab.supervisor.subscribe((run) => {
      const durable = endingRecords(durability.text(journalFile(lab.stateDir)), run.id).map((record) => record.privateFileRemovalFailure);
      if (!["starting", "running", "judging"].includes(run.state)) heard.push({ state: run.state, told: run.privateFileRemovalFailure, durable });
    });
    await within(lab.provider.arrived(1), "the child at work");
    privateFile(lab.stateDir); // control: there is one to remove
    const assignments = path.join(lab.stateDir, "assignments");
    fs.renameSync(assignments, `${assignments}-displaced`);
    fs.writeFileSync(assignments, "not a directory");
    asked.open();
    const [run] = await within(lab.supervisor.wait([id]), "wait");
    assert.ok(run);

    assert.equal(run.state, state, "the verdict was altered");
    assert.equal(run.reason, reason, "the reason was altered");
    const told = { code: "ENOTDIR" };
    assertTold(lab, run, told.code);
    assert.deepEqual(lab.supervisor.check(id), run);
    assert.deepEqual(lab.supervisor.list().find((listed) => listed.id === id), run);
    assert.deepEqual(heard, [{ state, told, durable: [told] }], "announced before it was durable");

    // A run whose file was removed says nothing of it, and its record is what it was before there was anything to say.
    assert.equal("privateFileRemovalFailure" in clean, false, "a removed file is told of");
    const records = endingRecords(read(journalFile(lab.stateDir)), clean.id);
    assert.deepEqual(records.map((record) => Object.keys(record).filter((key) => key !== "usage")), [["seq", "prev", "t", "run", "type", "ending", "sum"]]);
  });
}

test("a cancelled run stays cancelled and tells that its private file was not removed", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK }));
  await within(lab.provider.arrived(0), "first request");
  replaceByDirectory(privateFile(lab.stateDir));
  const [run] = await within(lab.supervisor.cancel([id]), "cancel");
  assert.ok(run);
  assert.equal(run.state, "cancelled", "the verdict was altered");
  assertTold(lab, run, "ERR_FS_EISDIR");
});

test("a run whose child cannot start tells that its private file was not removed", async (t) => {
  // Read between writing the private file and starting the child.
  const env = { get WANTED(): string { replaceByDirectory(privateFile(lab.stateDir)); return "x"; } };
  const lab = await createLab(t, () => ({ hang: true }), { env, pi: ["/nonexistent/pi"] });
  const run = await runToEnd(lab);
  assert.equal(run.state, "failed", "the verdict was altered");
  assert.match(run.reason ?? "", /^the child could not start: .*ENOENT/, "the reason was altered");
  assertTold(lab, run, "ERR_FS_EISDIR");
});

test("a run whose start throws tells that its private file was not removed", async (t) => {
  const env = { get WANTED(): string { replaceByDirectory(privateFile(lab.stateDir)); throw new Error("no such setting"); } };
  const lab = await createLab(t, () => ({ hang: true }), { env });
  const run = await runToEnd(lab);
  assert.equal(run.state, "crashed", "the verdict was altered");
  assert.match(run.reason ?? "", /no such setting/, "the reason was altered");
  assertTold(lab, run, "ERR_FS_EISDIR");
});

test("a run whose private file was written by half tells both why, and that the half was not removed", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const handle = await open("/dev/null", "r");
  await handle.close();
  const prototype = Reflect.getPrototypeOf(handle) ?? {};
  const real = handle.writeFile;
  t.after(() => Object.defineProperty(prototype, "writeFile", { value: real }));
  Object.defineProperty(prototype, "writeFile", {
    configurable: true,
    async value(this: FileHandle, content: Uint8Array) {
      const file = fs.readlinkSync(`/proc/self/fd/${this.fd}`);
      await real.call(this, content);
      replaceByDirectory(privateFile(lab.stateDir));
      assert.equal(path.dirname(file), path.join(lab.stateDir, "assignments"));
      throw new Error("the disk is gone");
    },
  });
  const run = await runToEnd(lab);
  assert.equal(run.state, "failed", "the verdict was altered");
  assert.match(run.reason ?? "", /the private assignment file could not be written: .*the disk is gone/, "why it was not written is not told");
  assertTold(lab, run, "ERR_FS_EISDIR");
  assert.equal(lab.provider.requests.length, 0);
});

test("what is told of a removal that failed is a code, never the text of the error", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { rm } = fs.promises;
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    if (path.basename(path.dirname(String(args[0]))) !== "assignments") return rm(...args);
    throw Object.assign(new Error(`could not remove ${MARK} hush-hush`), { code: "hush-hush" });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK }));
  await within(lab.provider.arrived(0), "first request");
  const [run] = await within(lab.supervisor.cancel([id]), "cancel");
  assert.ok(run);
  assert.equal(run.state, "cancelled", "the verdict was altered");
  assertTold(lab, run, "UNKNOWN");
  assert.doesNotMatch(read(journalFile(lab.stateDir)), /hush-hush/, "the journal tells the text of the error");
});

test("a private assignment removal failure is in the terminal result and journal", async (t) => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const lab = await createLab(t, async ({ n }) => {
    if (n === 1) {
      await blocked;
    }
    return { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] };
  });
  const control = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [baseline] = await within(lab.supervisor.wait([control.id]), "private-file cleanup control");
  assert.equal(baseline?.state, "done");
  assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "assignments")), [], "successful cleanup control");

  // A different task, or the control's checked result would be reused and no child would start.
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: "a second assignment", check: sh("true") }));
  await within(lab.provider.arrived(1), "child started");
  const assignments = path.join(lab.stateDir, "assignments");
  const displaced = path.join(lab.stateDir, "assignments-displaced");
  assert.equal(fs.readdirSync(assignments).length, 1, "private-file presence control");
  fs.renameSync(assignments, displaced);
  fs.writeFileSync(assignments, "blocks removal of the private file");
  release();

  const [run] = await within(lab.supervisor.wait([id]), "run after removal failure");
  assert.equal(run?.state, "done", "the run still reaches its normal check verdict");
  assert.match(JSON.stringify(run), /ENOTDIR|not a directory/i);
  assert.match(read(journalFile(lab.stateDir)), /ENOTDIR|not a directory/i);
});

test("a private file that somebody else removed is gone, and nothing is told of it", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK }));
  await within(lab.provider.arrived(0), "first request");
  fs.rmSync(privateFile(lab.stateDir));
  const [run] = await within(lab.supervisor.cancel([id]), "cancel");
  assert.equal(run?.state, "cancelled", "the verdict was altered");
  assert.equal(run.privateFileRemovalFailure, undefined, "a removed file is told of");
});
