// Ticket 15 stage 1: viewer panes through S1, against a real tmux server on a private socket.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { RunId } from "../src/supervisor.ts";
import { createLab, gate, sh, until, within, writeThenFinish } from "./support/lab.ts";
import type { ProviderRequest, Reply } from "./support/fake-provider.ts";
import { startPrivateTmux, type PrivateTmux } from "./support/tmux.ts";

/** A trivial real viewer: it keeps the pane alive and names the lab directory, so a pane left open is a process left behind. */
/** Every test ends within this, pass or fail: a red must never hold the shared lock. */
const TEST_MS = 60_000;
/** Each wait inside a test, well under TEST_MS. */
const WAIT_MS = 20_000;

const tailViewer = ({ eventLog }: { id: RunId; eventLog: string }) => ["tail", "-F", eventLog];

/** Holds the child's first request until `release` is opened, then writes and finishes. */
function heldThenFinish(release: Promise<void>) {
  const script = writeThenFinish();
  return async (request: ProviderRequest): Promise<Reply> => {
    if (request.n === 0) await release;
    return script(request);
  };
}

const paneOf = (tmux: PrivateTmux, id: string) => tmux.panes().find((pane) => pane.run === id);

/** Pane notes in the journal, read as the documented format says. */
function paneNotes(stateDir: string): { run?: string; reason: string }[] {
  const dir = path.join(stateDir, "journal");
  return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line))
    .flatMap((record) => typeof record === "object" && record !== null && "type" in record && record.type === "pane_note"
      && "reason" in record && typeof record.reason === "string"
      ? [{ reason: record.reason, ...("run" in record && typeof record.run === "string" ? { run: record.run } : {}) }] : []);
}

test("a run's viewer opens tagged in a tiled subagents window and closes when the run is done", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const opened = await until(() => paneOf(tmux, id), "viewer pane to open", 15_000);
  assert.equal(opened.window, "subagents");
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "tmux", open: 1, headless: 0 });
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await until(() => paneOf(tmux, id) === undefined, "viewer pane to close", 15_000);
  assert.deepEqual(paneNotes(lab.stateDir), []);
});

test("viewers of two runs share the subagents window, tiled", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  await until(() => paneOf(tmux, first.id) && paneOf(tmux, second.id), "both viewer panes to open", 15_000);
  const windows = tmux.tmux("list-windows", "-a", "-F", "#{window_name} #{window_panes} #{window_layout}").trim().split("\n");
  const subagents = windows.filter((line) => line.startsWith("subagents "));
  assert.equal(subagents.length, 1);
  assert.match(subagents[0] ?? "", /^subagents 2 /);
  const layout = tmux.tmux("display-message", "-p", "-t", tmux.panes().find((pane) => pane.run === first.id)?.id ?? "", "#{window_layout}").trim();
  tmux.tmux("select-layout", "-t", tmux.panes().find((pane) => pane.run === first.id)?.id ?? "", "tiled");
  const tiled = tmux.tmux("display-message", "-p", "-t", tmux.panes().find((pane) => pane.run === first.id)?.id ?? "", "#{window_layout}").trim();
  assert.equal(layout, tiled, "the window was not left in the tiled layout");
  release.open();
  await within(lab.supervisor.wait([first.id, second.id]), "runs to finish", WAIT_MS);
});

test("a failed run keeps its viewer open after the supervisor closes", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.ok(paneOf(tmux, id), "the failed run's viewer was closed");
});

test("an unverified run closes its viewer", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("sleep 30", 200) }));
  await until(() => paneOf(tmux, id), "control: the viewer pane to open", 15_000);
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to end unverified", WAIT_MS);
  assert.equal(snapshot?.state, "unverified");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.equal(paneOf(tmux, id), undefined);
  assert.deepEqual(paneNotes(lab.stateDir), []);
});

test("runs beyond the cap stay headless and the parent sees how many", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, max: 1, environment: tmux.environment, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  await until(() => paneOf(tmux, first.id), "first viewer to open", 15_000);
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  await until(() => lab.supervisor.doctor().panes.headless === 1, "second run to be counted headless", 15_000);
  assert.equal(paneOf(tmux, second.id), undefined);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "tmux", open: 1, headless: 1 });
  release.open();
  await within(lab.supervisor.wait([first.id, second.id]), "runs to finish", WAIT_MS);
  await until(() => lab.supervisor.doctor().panes.open === 0, "viewers to close", 15_000);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "tmux", open: 0, headless: 0 });
});

test("a spawn with pane false gets no viewer", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const quiet = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }), { pane: false });
  const shown = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  await until(() => paneOf(tmux, shown.id), "the control run's viewer to open", 15_000);
  assert.equal(paneOf(tmux, quiet.id), undefined);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "tmux", open: 1, headless: 0 });
  release.open();
  await within(lab.supervisor.wait([quiet.id, shown.id]), "runs to finish", WAIT_MS);
});

test("panes are off unless enabled", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.deepEqual(tmux.panes().map((pane) => pane.window), ["parent"]);
  assert.equal(lab.supervisor.doctor().panes.backend, null);
});

test("an innermost backend that is not built yet leaves runs headless with one journal note", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: { ...tmux.environment, HC_TERMINAL_SOCKET: path.join(tmux.socket, "..", "herdr") }, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 1") }));
  await within(lab.supervisor.wait([first.id, second.id]), "runs to fail", WAIT_MS);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.deepEqual(tmux.panes().map((pane) => pane.window), ["parent"]);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.reason ?? "", /herdr/);
  assert.equal(lab.supervisor.doctor().panes.backend, null);
});

test("a named backend that is missing leaves runs headless with one journal note", { timeout: TEST_MS }, async (t) => {
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, backend: "tmux", environment: {}, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.reason ?? "", /tmux/);
});

test("a viewer closed by hand changes nothing but one journal note", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const opened = await until(() => paneOf(tmux, id), "viewer pane to open", 15_000);
  tmux.tmux("kill-pane", "-t", opened.id);
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.run, id);
});

test("a viewer that cannot open changes nothing but one journal note", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  tmux.tmux("kill-server");
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.run, id);
});

test("the next supervisor start removes kept viewers of finished runs and leaves other panes", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.ok(paneOf(tmux, id), "control: the failed run's viewer was kept");
  const stranger = tmux.tmux("split-window", "-d", "-P", "-F", "#{pane_id}", "-t", "parent", "cat").trim();
  tmux.tmux("set-option", "-p", "-t", stranger, "@pi-subagents-run", "00000000-0000-4000-8000-000000000000");
  const { createSupervisor } = await import("../src/supervisor.ts");
  const again = await createSupervisor({
    stateDir: lab.stateDir, agents: { writer: { model: "fake/fake", tools: ["read"] } }, containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  try {
    assert.equal(paneOf(tmux, id), undefined);
    assert.ok(paneOf(tmux, "00000000-0000-4000-8000-000000000000"), "a pane of a run this journal does not know was removed");
  } finally {
    await again.close();
  }
});

test("a real tmux pane runs the real viewer, which shows the run's header and never its task", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: tmux.environment },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: "header-canary task\nsecond line", check: sh("echo 'check said no'; exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  const pane = await until(() => paneOf(tmux, id), "viewer pane to open", WAIT_MS);
  const screen = await until(() => {
    const text = tmux.tmux("capture-pane", "-p", "-t", pane.id);
    return /check said no/.test(text) ? text : undefined;
  }, "viewer to draw the ending", WAIT_MS);
  assert.match(screen, /^writer$/m);
  assert.doesNotMatch(screen, /header-canary|second line/);
  assert.match(screen, /requests \d+ · tokens \d+ · elapsed \d+s/);
  assert.match(screen, /failed/);
});

test("a queued run has no viewer until it starts", { timeout: TEST_MS }, async (t) => {
  const tmux = startPrivateTmux(t);
  const release = gate();
  t.after(() => release.open()); // a failing test still lets the held run end, so teardown does not wait forever
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    limits: { maxLive: 1, memoryFloor: 0 },
    panes: { enabled: true, environment: tmux.environment, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  await until(() => paneOf(tmux, first.id), "first viewer to open", 15_000);
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  assert.equal(lab.supervisor.check(second.id).state, "queued");
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(paneOf(tmux, second.id), undefined, "a queued run got a viewer");
  release.open();
  await until(() => paneOf(tmux, second.id), "the second viewer to open once it starts", 15_000);
  await within(lab.supervisor.wait([first.id, second.id]), "runs to finish", WAIT_MS);
});
