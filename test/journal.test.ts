import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { endings, journalFile, parseLine, parseLines } from "./support/journal.ts";
import { durability } from "./support/durability.ts";
import { createLab, read, sh, within, writeThenFinish } from "./support/lab.ts";

const TERMINAL = /^(done|unverified|blocked|failed|cancelled|timed_out|crashed|interrupted)$/;

test("the terminal record is fsynced before subscribe, wait or list can see the state, and written exactly once", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const { supervisor } = lab;
  // Each time anyone could learn of an ending, note whether its record was already durable.
  const seen: { by: string; state: string; durable: number }[] = [];
  const note = (by: string, id: string, state: string) =>
    seen.push({ by, state, durable: endings(durability.text(journalFile(lab.stateDir)), id).length });
  supervisor.subscribe((run) => { if (TERMINAL.test(run.state)) note("subscribe", run.id, run.state); });
  durability.onSync((file) => {
    if (!file.startsWith(lab.stateDir)) return;
    for (const run of supervisor.list()) if (TERMINAL.test(run.state)) note("list during fsync", run.id, run.state);
  });
  const { id } = await supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(supervisor.wait([id]), "wait");
  note("wait", id, run?.state ?? "");
  // Nothing after the end writes a second ending.
  await supervisor.wait([id]);
  await supervisor.close();
  assert.deepEqual(seen.filter((s) => s.durable !== 1 || s.state !== "done"), []);
  assert.equal(seen.filter((s) => s.by === "subscribe").length, 1);
  assert.ok(seen.some((s) => s.by === "wait"));
  assert.deepEqual(endings(read(journalFile(lab.stateDir)), id), ["done"]);
});

test("a run is durable before spawn says so, including the directory entries of a new journal", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const file = journalFile(lab.stateDir);
  assert.equal(parseLines(durability.text(file)).filter((r) => r.type === "run_accepted" && r.run === id).length, 1);
  for (const dir of [path.dirname(file), lab.stateDir, lab.dir]) assert.ok(durability.directory(dir), `${dir} fsynced`);
});

test("the journal is LF-only JSON lines with contiguous sequence numbers, each carrying its own hash and the previous one's", async (t) => {
  const separators = "a b c\nd";
  const lab = await createLab(t, writeThenFinish("good", separators));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([id]), "wait");
  await lab.supervisor.close();
  const text = read(journalFile(lab.stateDir));
  assert.ok(text.endsWith("\n"));
  const raw = text.slice(0, -1).split("\n");
  let previous = "0".repeat(64);
  raw.forEach((line, i) => {
    const parts = /^(\{.*),"sum":"([0-9a-f]{64})"\}$/su.exec(line);
    assert.ok(parts, `record ${i + 1} ends in a checksum: ${line}`);
    assert.equal(createHash("sha256").update(parts[1] + "}").digest("hex"), parts[2]);
    assert.equal(parseLine(line).seq, i + 1);
    assert.equal(parseLine(line).prev, previous);
    previous = parts[2] ?? "";
  });
  assert.deepEqual(raw.map((line) => parseLine(line).type), [
    "supervisor_opened", "run_accepted", "child_started", "claimed", "checked", "run_ended", "supervisor_closed",
  ]);
  assert.equal(parseLine(raw[3] ?? "").claim?.summary, separators);
});
