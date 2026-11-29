import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, within } from "./support/lab.ts";
import { fakePi } from "./support/fake-pi.ts";

test("a child process does not inherit the state-directory lock descriptor", async (t) => {
  const result = path.join("/tmp", `pi-subagents-fds-${process.pid}-${Date.now()}`);
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "done", summary: "s", evidence: "e" }]] }), {
    wantedEnv: { FD_RESULT: result },
    piWith: () => fakePi(t, `
      const targets = fs.readdirSync("/proc/self/fd").map((fd) => {
        try { return fs.readlinkSync("/proc/self/fd/" + fd); } catch { return "closed"; }
      });
      fs.writeFileSync(process.env.FD_RESULT, targets.join("\\n"));
      send(finish(claim)); send(stopped); send(settled);
    `),
  });
  t.after(() => fs.rmSync(result, { force: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "descriptor probe");
  const targets = fs.readFileSync(result, "utf8");
  assert.notEqual(targets.length, 0, "the child inspected its descriptors");
  assert.equal(targets.includes(lab.stateDir), false, "the child inherited or opened the locked state directory");
});
