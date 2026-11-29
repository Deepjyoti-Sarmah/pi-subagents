import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";
import { endings, journalFile, parseLines } from "./support/journal.ts";
import { createLab, sh, within } from "./support/lab.ts";

test("every durable journal prefix leaves exactly one terminal state and never repeats work", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([id]), "completed source run");
  await lab.supervisor.close();
  const source = fs.readFileSync(journalFile(lab.stateDir), "utf8").split("\n").filter(Boolean);
  const runRecords = parseLines(source.join("\n"));
  const acceptedAt = runRecords.findIndex((record) => record.type === "run_accepted" && record.run === id);
  assert.ok(acceptedAt >= 0, "the source run has an accepted record");

  for (let count = acceptedAt + 1; count <= source.length; count += 1) {
    const stateDir = path.join(lab.dir, `crash-prefix-${count}`);
    const journalDir = path.join(stateDir, "journal");
    fs.mkdirSync(journalDir, { recursive: true });
    fs.writeFileSync(path.join(journalDir, "000001.jsonl"), `${source.slice(0, count).join("\n")}\n`);
    const successor = await createSupervisor({ stateDir, agents: {} });
    const snapshot = successor.list().find((run) => run.id === id);
    assert.ok(snapshot, `prefix ${count} did not restore the run`);
    const expected = runRecords.slice(0, count).some((record) => record.type === "run_ended" && record.run === id) ? "done" : "interrupted";
    assert.equal(snapshot.state, expected, `prefix ${count} inferred the wrong terminal state`);
    assert.equal(lab.provider.requests.length, 1, `prefix ${count} restarted child work`);
    await successor.close();
    const text = fs.readdirSync(journalDir).sort().map((name) => fs.readFileSync(path.join(journalDir, name), "utf8")).join("");
    assert.deepEqual(endings(text, id), [expected], `prefix ${count} did not leave exactly one terminal fact`);
  }
});
