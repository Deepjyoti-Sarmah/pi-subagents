// Children cannot run code (their tools only read and edit files), so the instructions must not
// make "I could not run it" a blocker. Live probe 2026-12-02: 2 of 6 children ended blocked for exactly that.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, within } from "./support/lab.ts";

/** The child pi receives its instructions in argv; the probe exits 3 unless they match every pattern. */
async function instructionsMatch(t: TestContext, patterns: RegExp[]): Promise<void> {
  const sources = JSON.stringify(patterns.map((pattern) => [pattern.source, pattern.flags]));
  const probe = `const text = process.argv[process.argv.indexOf("--append-system-prompt") + 1] ?? "";
    if (!${sources}.every(([source, flags]) => new RegExp(source, flags).test(text))) process.exit(3);
    send(finish(claim)); send(stopped); send(settled)`;
  const lab = await createLab(t, () => { throw new Error("no provider call expected"); }, { pi: fakePi(t, probe) });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  // No check is given, so a child whose instructions matched ends unverified; one that exited 3 does not.
  assert.equal(run?.state, "unverified", JSON.stringify(run));
}

test("child instructions say that being unable to run code is not a blocker", (t) =>
  instructionsMatch(t, [/cannot run code[^.]*not a blocker/i]));

test("child instructions say how a child without a shell verifies its work", (t) =>
  instructionsMatch(t, [/verify[^.]*reading/i]));

test("child instructions still keep blocked for real blockers", (t) =>
  instructionsMatch(t, [/status=blocked/, /contradictory requirements/]));

test("child instructions still forbid done for unverified work", (t) =>
  instructionsMatch(t, [/not report done for work you have not verified/i]));
