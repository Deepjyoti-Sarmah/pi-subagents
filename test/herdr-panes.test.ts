// Ticket 15: viewer panes through S1, against a real private herdr core (test/support/herdr.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { RunId } from "../src/supervisor.ts";
import { createLab, gate, sh, until, within, writeThenFinish } from "./support/lab.ts";
import type { ProviderRequest, Reply } from "./support/fake-provider.ts";
import { startPrivateHerdr, type PrivateHerdr } from "./support/herdr.ts";
import { startPrivateTmux } from "./support/tmux.ts";

/** Every test ends within this, pass or fail: a red must never hold the shared lock. */
const TEST_MS = 60_000;
/** Each wait inside a test, well under TEST_MS. */
const WAIT_MS = 20_000;
const LABEL = "pi-subagents";

const tailViewer = ({ eventLog }: { id: RunId; eventLog: string }) => ["tail", "-F", eventLog];

function heldThenFinish(release: Promise<void>) {
  const script = writeThenFinish();
  return async (request: ProviderRequest): Promise<Reply> => {
    if (request.n === 0) await release;
    return script(request);
  };
}

const viewerOf = (herdr: PrivateHerdr, id: string) => herdr.terminals().find((terminal) => terminal.labels[LABEL] === id);

function paneNotes(stateDir: string): { run?: string; reason: string }[] {
  const dir = path.join(stateDir, "journal");
  return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line))
    .flatMap((record) => typeof record === "object" && record !== null && "type" in record && record.type === "pane_note"
      && "reason" in record && typeof record.reason === "string"
      ? [{ reason: record.reason, ...("run" in record && typeof record.run === "string" ? { run: record.run } : {}) }] : []);
}

test("a run's viewer opens as a labelled herdr terminal and is removed when the run is done", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: herdr.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const opened = await until(() => viewerOf(herdr, id), "viewer terminal to open", 15_000);
  assert.equal(opened.state, "live");
  assert.equal(opened.name, `sa-${id.slice(0, 8)}`);
  assert.equal(opened.parent, herdr.environment.HC_TERMINAL_ID);
  assert.deepEqual(herdr.addresses("--label", `${LABEL}=${id}`), [opened.address]);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "herdr", open: 1, headless: 0 });
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await until(() => viewerOf(herdr, id) === undefined, "viewer terminal to be removed", 15_000);
  assert.deepEqual(paneNotes(lab.stateDir), []);
});

test("a failed run keeps its herdr viewer, and the next supervisor start removes it and leaves other terminals", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: herdr.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.equal(viewerOf(herdr, id)?.state, "live", "the failed run's viewer was not kept");
  const stranger = "00000000-0000-4000-8000-000000000000";
  herdr.hc("run", "--bg", "--json", "--name", "stranger", "--label", `${LABEL}=${stranger}`, "--", "cat");
  const { createSupervisor } = await import("../src/supervisor.ts");
  const again = await createSupervisor({
    stateDir: lab.stateDir, agents: { writer: { model: "fake/fake", tools: ["read"] } }, containment: { allowUncontained: true },
    panes: { enabled: true, environment: herdr.environment, viewer: tailViewer },
  });
  try {
    assert.equal(viewerOf(herdr, id), undefined);
    assert.ok(viewerOf(herdr, stranger), "a terminal of a run this journal does not know was removed");
    assert.ok(herdr.terminals().some((terminal) => terminal.name === "parent"), "the parent terminal was removed");
  } finally {
    await again.close();
  }
});

test("a herdr viewer removed by hand changes nothing but one journal note", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: herdr.environment, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const opened = await until(() => viewerOf(herdr, id), "viewer terminal to open", 15_000);
  herdr.hc("kill", opened.address, "--json");
  herdr.hc("rm", opened.address, "--json");
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0]?.run, id);
});

test("runs beyond the cap get no herdr viewer and the parent sees how many", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, max: 1, environment: herdr.environment, viewer: tailViewer },
  });
  const first = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  await until(() => viewerOf(herdr, first.id), "first viewer to open", 15_000);
  const second = await lab.supervisor.spawn(lab.assignment({ task: "change a.txt again", check: sh("exit 0") }));
  await until(() => lab.supervisor.doctor().panes.headless === 1, "second run to be counted headless", 15_000);
  assert.equal(viewerOf(herdr, second.id), undefined);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "herdr", open: 1, headless: 1 });
  release.open();
  await within(lab.supervisor.wait([first.id, second.id]), "runs to finish", WAIT_MS);
  await until(() => viewerOf(herdr, first.id) === undefined, "viewer to be removed", 15_000);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "herdr", open: 0, headless: 0 });
});

test("a herdr viewer types no note into the parent terminal", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t, { notes: true });
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    // A viewer that exits by itself: its exit is the event hc would note to the parent.
    panes: { enabled: true, environment: herdr.environment, viewer: () => ["sh", "-c", "exit 7"] },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  const viewer = await until(() => { const found = viewerOf(herdr, id); return found?.state === "finished" ? found : undefined; }, "viewer to exit", WAIT_MS);
  // Control: a child started the same way but without --no-notify is noted in the parent.
  herdr.hc("run", "--bg", "--json", "--name", "control", "--parent", herdr.environment.HC_TERMINAL_ID ?? "", "--", "sh", "-c", "exit 7");
  const parent = herdr.environment.HC_TERMINAL_ID ?? "";
  const screen = await until(() => { const text = herdr.read(parent); return /control exited/.test(text) ? text : undefined; }, "control note in the parent", WAIT_MS);
  assert.doesNotMatch(screen, new RegExp(`${viewer.address} |${viewer.name}`));
});

test("a real herdr terminal runs the real viewer, which shows the run's header and never its task", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: herdr.environment },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: "header-canary task\nsecond line", check: sh("echo 'check said no'; exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  const viewer = await until(() => viewerOf(herdr, id), "viewer terminal to open", WAIT_MS);
  const screen = await until(() => { const text = herdr.read(viewer.address); return /check failed — see subagents_check/.test(text) ? text : undefined; }, "viewer to draw the ending", WAIT_MS);
  assert.match(screen, /^writer$/m);
  assert.doesNotMatch(screen, /header-canary|second line/);
  assert.doesNotMatch(screen, /check said no/, "the check output reached the viewer");
  assert.match(screen, /requests \d+ · tokens \d+ · elapsed \d+s/);
  assert.match(screen, /failed/);
});

test("herdr wins over tmux in auto mode", { timeout: TEST_MS }, async (t) => {
  const herdr = startPrivateHerdr(t);
  const tmux = startPrivateTmux(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: { ...tmux.environment, ...herdr.environment }, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.ok(viewerOf(herdr, id), "no herdr viewer");
  assert.deepEqual(tmux.panes().map((pane) => pane.window), ["parent"]);
  assert.equal(lab.supervisor.doctor().panes.backend, "herdr");
});

test("a named herdr backend outside herdr leaves runs headless with one journal note", { timeout: TEST_MS }, async (t) => {
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, backend: "herdr", environment: {}, viewer: tailViewer },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  const notes = paneNotes(lab.stateDir);
  assert.equal(notes.length, 1);
  assert.match(notes[0]?.reason ?? "", /herdr/);
});
