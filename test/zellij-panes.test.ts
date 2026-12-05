// Ticket 16: viewer panes through S1, against a real private zellij session (test/support/zellij.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { RunId } from "../src/supervisor.ts";
import { createLab, gate, sh, until, within, writeThenFinish } from "./support/lab.ts";
import type { ProviderRequest, Reply } from "./support/fake-provider.ts";
import { startPrivateZellij, type PrivateZellij } from "./support/zellij.ts";

/** Every test ends within this, pass or fail: a red must never hold the shared lock. */
const TEST_MS = 60_000;
const WAIT_MS = 20_000;
const TAB = "subagents";

const tailViewer = ({ eventLog }: { id: RunId; eventLog: string }) => ["tail", "-F", eventLog];

function heldThenFinish(release: Promise<void>) {
  const script = writeThenFinish();
  return async (request: ProviderRequest): Promise<Reply> => {
    if (request.n === 0) await release;
    return script(request);
  };
}

const viewerOf = (zellij: PrivateZellij, id: string) => zellij.panes().find((pane) => pane.title === id);

function paneNotes(stateDir: string): { run?: string; reason: string }[] {
  const dir = path.join(stateDir, "journal");
  return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line))
    .flatMap((record) => typeof record === "object" && record !== null && "type" in record && record.type === "pane_note"
      && "reason" in record && typeof record.reason === "string"
      ? [{ reason: record.reason, ...("run" in record && typeof record.run === "string" ? { run: record.run } : {}) }] : []);
}

test("viewers open as named panes in one zellij subagents tab and close when their runs are done", { timeout: TEST_MS }, async (t) => {
  const zellij = await startPrivateZellij(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: zellij.environment, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  await until(() => viewerOf(zellij, first.id) && viewerOf(zellij, second.id), "both viewers to open", 15_000);
  assert.deepEqual(zellij.panes().filter((pane) => pane.tab === TAB).map((pane) => pane.title).sort(), [first.id, second.id].sort(),
    "the subagents tab holds exactly the two viewers");
  assert.equal(viewerOf(zellij, first.id)?.exited, false);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "zellij", open: 2, headless: 0 });
  release.open();
  const snapshots = await within(lab.supervisor.wait([first.id, second.id]), "runs to finish", WAIT_MS);
  assert.deepEqual(snapshots.map((snapshot) => snapshot.state), ["done", "done"]);
  await until(() => !viewerOf(zellij, first.id) && !viewerOf(zellij, second.id), "viewers to close", 15_000);
  assert.ok(zellij.panes().some((pane) => pane.tab !== TAB), "the parent's own pane was closed");
  assert.deepEqual(paneNotes(lab.stateDir), []);
});

test("a failed run keeps its zellij viewer, and the next supervisor start closes it and leaves other panes", { timeout: TEST_MS }, async (t) => {
  const zellij = await startPrivateZellij(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: zellij.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.ok(viewerOf(zellij, id), "the failed run's viewer was not kept");
  const stranger = "00000000-0000-4000-8000-000000000000";
  zellij.zellij("-s", "parent", "run", "--no-focus", "--name", stranger, "--", "cat");
  await until(() => viewerOf(zellij, stranger), "stranger pane to open", 15_000);
  const { createSupervisor } = await import("../src/supervisor.ts");
  const again = await createSupervisor({
    stateDir: lab.stateDir, agents: { writer: { model: "fake/fake", tools: ["read"] } }, containment: { allowUncontained: true },
    panes: { enabled: true, environment: zellij.environment, viewer: tailViewer },
  });
  try {
    assert.equal(viewerOf(zellij, id), undefined);
    assert.ok(viewerOf(zellij, stranger), "a pane of a run this journal does not know was closed");
  } finally {
    await again.close();
  }
});

test("a zellij viewer closed by hand changes nothing but one journal note", { timeout: TEST_MS }, async (t) => {
  const zellij = await startPrivateZellij(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: zellij.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const opened = await until(() => viewerOf(zellij, id), "viewer to open", 15_000);
  zellij.zellij("-s", "parent", "action", "close-pane", "--pane-id", opened.id);
  await until(() => !viewerOf(zellij, id), "viewer to be gone", 15_000);
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.run, id);
});

test("a named zellij backend outside zellij leaves runs headless with one journal note", { timeout: TEST_MS }, async (t) => {
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, backend: "zellij", environment: {}, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.reason ?? "", /zellij/);
});
