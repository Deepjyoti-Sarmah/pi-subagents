// Ticket 06: a contained check has no network and no home, and runs under memory and task caps.
// Each probe also runs outside the sandbox first, as a control that it would see what the check must not.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { claimingPi } from "./support/fake-pi.ts";
import { createLab, sh, within, type Lab } from "./support/lab.ts";
import type { SupervisorOptions, RunSnapshot } from "../src/supervisor.ts";

type Checks = NonNullable<NonNullable<SupervisorOptions["containment"]>["checks"]>;

const claiming = (t: TestContext, checks: Checks = {}) =>
  createLab(t, () => ({ hang: true }), { pi: claimingPi(t), containment: { checks } });

async function judged(lab: Lab, script: string): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(script, 60_000) }));
  const [run] = await within(lab.supervisor.wait([id]), "wait", 90_000);
  if (!run) throw new Error("no run");
  return run;
}

/** Exits 0 when the probe is denied, 1 when it got through. */
const outside = (script: string): number => {
  try { execFileSync("/bin/sh", ["-c", script], { stdio: "ignore" }); return 0; } catch { return 1; }
};

function journalTypes(stateDir: string): unknown[] {
  const dir = path.join(stateDir, "journal");
  return fs.readdirSync(dir).flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").split("\n").filter(Boolean))
    .map((line): unknown => JSON.parse(line));
}

test("a check cannot reach a server on the host, even on loopback", async (t) => {
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const port = address.port;
  const denied = `node -e 'require("net").connect(${port}, "127.0.0.1").on("connect", () => process.exit(1)).on("error", () => process.exit(0))'`;
  assert.equal(outside(denied), 1, "control: the probe reaches the server from outside the sandbox");
  const run = await judged(await claiming(t), denied);
  assert.equal(run.state, "done", `the check reached the host: ${JSON.stringify(run)}`);
});

test("a check sees an empty home but can still run node", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, "secret"), "x");
  const hidden = await claiming(t, { home });
  const probe = `test ! -e ${JSON.stringify(path.join(home, "secret"))} && node -e 0`;
  assert.equal(outside(probe), 1, "control: the secret is visible outside the sandbox");
  const run = await judged(hidden, probe);
  assert.equal(run.state, "done", `the check saw the home or could not run node: ${JSON.stringify(run)}`);
});

test("a check past its memory cap is killed, and one under it passes", async (t) => {
  const lab = await claiming(t, { memoryMaxBytes: 64 * 1024 ** 2 });
  const grow = (mib: number) => `node -e 'const a = []; for (let i = 0; i < ${mib}; i++) a.push(Buffer.alloc(1 << 20, 1))'`;
  assert.equal((await judged(lab, grow(8))).state, "done", "control: a small check passes under the cap");
  assert.notEqual((await judged(lab, grow(512))).state, "done", "a check grew past its memory cap");
});

test("a check cannot hold more processes than its task cap", async (t) => {
  // The cap counts threads, and the node wrapper that runs every check holds about a dozen of them.
  // A shell whose fork is refused gives up, so the probe passes only if all of its sleepers started.
  const allStarted = (n: number) => `for i in $(seq ${n}); do sleep 5 & done; set -- /proc/[0-9]*; test $# -ge ${n}`;
  const capped = await claiming(t, { tasksMax: 48 });
  assert.equal((await judged(capped, allStarted(4))).state, "done", "control: a few processes fit under the cap");
  assert.notEqual((await judged(capped, allStarted(80))).state, "done", "a check held 80 processes under a cap of 48");
  const roomy = await claiming(t, { tasksMax: 512 });
  assert.equal((await judged(roomy, allStarted(80))).state, "done", "control: under a roomy cap all 80 start");
});

test("without a systemd scope, checks run uncapped and the journal says so once", async (t) => {
  const lab = await claiming(t, { systemdRunPath: path.join("/nonexistent", "systemd-run") });
  assert.equal((await judged(lab, "true")).state, "done");
  const notes = journalTypes(lab.stateDir).filter((record) =>
    typeof record === "object" && record !== null && "type" in record && record.type === "check_limits_note");
  assert.equal(notes.length, 1, JSON.stringify(notes));
});

test("a check's own shell variables reach it unexpanded through the scope", async (t) => {
  const run = await judged(await claiming(t), `kind=fine; test "$kind" = fine && test "\${kind}" = fine`);
  assert.equal(run.state, "done", `the scope expanded the check's variables: ${JSON.stringify(run)}`);
});
