// Ticket 16: viewer windows in a real Ghostty (owner OK, 2026-12-04), with a private HOME and config
// (test/support/ghostty.ts). Real desktop windows open, so there are only two, and each test ends with none left.
import assert from "node:assert/strict";
import test from "node:test";
import { createLab, gate, sh, until, within, writeThenFinish } from "./support/lab.ts";
import type { ProviderRequest, Reply } from "./support/fake-provider.ts";
import { startPrivateGhostty, type PrivateGhostty } from "./support/ghostty.ts";

const TEST_MS = 60_000;
const WAIT_MS = 20_000;

function heldThenFinish(release: Promise<void>) {
  const script = writeThenFinish();
  return async (request: ProviderRequest): Promise<Reply> => {
    if (request.n === 0) await release;
    return script(request);
  };
}

const windowOf = (ghostty: PrivateGhostty, id: string) => ghostty.windows().find((window) => window.argv.includes(id));

test("in Ghostty a run's viewer opens in its own window, which closes itself when the run is done", { timeout: TEST_MS }, async (t) => {
  const ghostty = startPrivateGhostty(t);
  const release = gate();
  t.after(() => release.open());
  const lab = await createLab(t, heldThenFinish(release.opened), {
    containment: { allowUncontained: true },
    panes: { enabled: true, environment: ghostty.environment },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 0") }));
  const window = await until(() => windowOf(ghostty, id), "Ghostty window to open", 15_000);
  assert.ok(window.argv.includes("--gtk-single-instance=false"), "the window could be handed to the user's Ghostty");
  assert.ok(window.argv.includes("--wait-key"), "a kept viewer would never close");
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "ghostty", open: 1, headless: 0 });
  release.open();
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to finish", WAIT_MS);
  assert.equal(snapshot?.state, "done");
  await until(() => windowOf(ghostty, id) === undefined, "the window to close itself", WAIT_MS);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  assert.deepEqual(lab.supervisor.doctor().panes, { backend: "ghostty", open: 0, headless: 0 });
});

test("in Ghostty a failed run's window stays open after the supervisor closes", { timeout: TEST_MS }, async (t) => {
  const ghostty = startPrivateGhostty(t);
  const lab = await createLab(t, writeThenFinish(), {
    containment: { allowUncontained: true },
    panes: { enabled: true, backend: "ghostty", environment: ghostty.environment },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("exit 1") }));
  const [snapshot] = await within(lab.supervisor.wait([id]), "run to fail", WAIT_MS);
  assert.equal(snapshot?.state, "failed");
  await until(() => windowOf(ghostty, id), "Ghostty window to open", 15_000);
  await within(lab.supervisor.close(), "supervisor to close", WAIT_MS);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.ok(windowOf(ghostty, id), "the failed run's window closed without a key press");
  await ghostty.dismiss(id); // only the user can close it otherwise
});
