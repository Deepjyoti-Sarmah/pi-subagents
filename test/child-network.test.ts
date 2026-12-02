// A contained child must reach its provider, so name lookup has to work inside the sandbox.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, within } from "./support/lab.ts";

test("a contained child can read the host's resolver configuration", async (t) => {
  const host = fs.readFileSync("/etc/resolv.conf", "utf8");
  const probe = `let seen = ""; try { seen = fs.readFileSync("/etc/resolv.conf", "utf8"); } catch {}
    if (seen !== ${JSON.stringify(host)}) process.exit(3);
    send(finish(claim)); send(stopped); send(settled)`;
  const lab = await createLab(t, () => { throw new Error("no provider call expected"); }, { pi: fakePi(t, probe) });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  // No check is given, so a child that got its claim out ends unverified; one that could not read the file crashes.
  assert.equal(run?.state, "unverified", JSON.stringify(run));
});
