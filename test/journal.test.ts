import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { endings, journalFile, parseLine, parseLines } from "./support/journal.ts";
import { createSupervisor } from "../src/supervisor.ts";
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

/** The lines of a journal, whose form and chain of hashes are intact. */
function chained(text: string): string[] {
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
  return raw;
}

test("the journal is LF-only JSON lines with contiguous sequence numbers, each carrying its own hash and the previous one's", async (t) => {
  const separators = "a b c\nd";
  const lab = await createLab(t, writeThenFinish("good", separators));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([id]), "wait");
  await lab.supervisor.close();
  const text = read(journalFile(lab.stateDir));
  const raw = chained(text);
  assert.deepEqual(raw.map((line) => parseLine(line).type), [
    "supervisor_opened", "run_accepted", "child_started", "claimed", "checked", "run_ended", "supervisor_closed",
  ]);
  assert.equal(parseLine(raw[3] ?? "").claim?.summary, separators);
});

test("records of runs that begin at the same time are written one after the other", async (t) => {
  // Every run live at once, so the live-run limit (ticket 17) queues none of them.
  const lab = await createLab(t, () => ({ hang: true }), { pi: ["/nonexistent/pi"], limits: { maxLive: 20, memoryFloor: 0 } });
  const spawned = await Promise.all(Array.from({ length: 20 }, (_, i) => lab.supervisor.spawn(lab.assignment({ task: `run ${i}` }))));
  await within(lab.supervisor.wait(spawned.map(({ id }) => id)), "wait");
  const raw = chained(read(journalFile(lab.stateDir)));
  const types = raw.map((line) => parseLine(line).type).reduce<Record<string, number>>((count, type) => {
    count[type] = (count[type] ?? 0) + 1;
    return count;
  }, {});
  assert.deepEqual(types, { supervisor_opened: 1, run_accepted: 20, child_started: 20, run_ended: 20 });
});

test("a state directory has one live supervisor owner", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  await assert.rejects(createSupervisor({ stateDir: lab.stateDir, agents: {} }), /already owned/);
  await lab.supervisor.close();
  const successor = await createSupervisor({ stateDir: lab.stateDir, agents: {} });
  await successor.close();
  const dir = path.join(lab.stateDir, "journal");
  const types = fs.readdirSync(dir).sort().map((name) => chained(read(dir, name)).map((line) => parseLine(line).type));
  assert.equal(types.length, 2);
  assert.deepEqual(types, [["supervisor_opened", "supervisor_closed"], ["supervisor_opened", "supervisor_closed"]]);
});


test("startup ignores an unterminated tail and refuses corruption in a complete record", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  await lab.supervisor.close();
  const original = read(journalFile(lab.stateDir));
  fs.appendFileSync(journalFile(lab.stateDir), '{"seq":2,"torn":');
  const successor = await createSupervisor({ stateDir: lab.stateDir, agents: {} });
  await successor.close();
  const segments = fs.readdirSync(path.join(lab.stateDir, "journal")).sort();
  assert.equal(segments.length, 2);
  assert.equal(read(path.join(lab.stateDir, "journal", segments[0] ?? "")), original + '{"seq":2,"torn":');

  const secondState = path.join(lab.dir, "corrupt-state");
  const first = await createSupervisor({ stateDir: secondState, agents: {} });
  await first.close();
  const damaged = journalFile(secondState);
  const bytes = fs.readFileSync(damaged);
  bytes[bytes.indexOf('"type":"supervisor_opened"') + 8] = 88;
  fs.writeFileSync(damaged, bytes);
  const before = fs.readFileSync(damaged);
  await assert.rejects(createSupervisor({ stateDir: secondState, agents: {} }), /journal corruption/);
  assert.deepEqual(fs.readFileSync(damaged), before);
});

test("list restores a completed run from the journal after restart", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await lab.supervisor.wait([id]);
  await lab.supervisor.close();

  const successor = await createSupervisor({ stateDir: lab.stateDir, agents: {} });
  t.after(() => successor.close());
  assert.deepEqual(successor.list().map(({ id: restored, state }) => [restored, state]), [[id, "done"]]);
});

test("an accepted run without a durable ending is recorded as interrupted on restart", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await lab.supervisor.wait([id]);
  await lab.supervisor.close();

  const file = journalFile(lab.stateDir);
  const raw = chained(read(file));
  const claimIndex = raw.findIndex((line) => parseLine(line).type === "claimed");
  assert.ok(claimIndex > 0);
  fs.writeFileSync(file, `${raw.slice(0, claimIndex + 1).join("\n")}\n`);

  const successor = await createSupervisor({ stateDir: lab.stateDir, agents: {} });
  t.after(() => successor.close());
  assert.deepEqual(successor.list().map(({ id: restored, state }) => [restored, state]), [[id, "interrupted"]]);
  assert.deepEqual(endings(read(path.join(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal")).sort().at(-1) ?? "")), id), ["interrupted"]);
  assert.equal(lab.provider.requests.length, 2);
});
