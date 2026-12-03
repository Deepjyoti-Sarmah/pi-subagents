// Ticket 15: viewer panes through S1, against a real private herdr core (test/support/herdr.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { RunId } from "../src/supervisor.ts";
import { createLab, gate, sh, until, within, writeThenFinish } from "./support/lab.ts";
import type { ProviderRequest, Reply } from "./support/fake-provider.ts";
import { startPrivateHerdr, type PrivateHerdr } from "./support/herdr.ts";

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
