import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, within } from "./support/lab.ts";

test("restoring a protected file never follows a symlinked parent out of the root", async (t) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-scope-outside-")));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "check.sh"), "outside\n");
  fs.writeFileSync(path.join(outside, "keep.txt"), "keep\n");
  const plant = `fs.rmSync("scripts", { recursive: true }); fs.symlinkSync(${JSON.stringify(outside)}, "scripts");`;
  const lab = await createLab(t, () => { throw new Error("no provider call expected"); }, {
    pi: fakePi(t, `${plant} send(finish(claim)); send(stopped); send(settled)`),
  });
  fs.mkdirSync(path.join(lab.root, "scripts"));
  fs.writeFileSync(path.join(lab.root, "scripts", "check.sh"), "exit 0\n");

  const { id } = await lab.supervisor.spawn(lab.assignment({ check: { command: ["bash", "scripts/check.sh"] } }));
  await within(lab.supervisor.wait([id]), "wait");

  assert.equal(fs.readFileSync(path.join(outside, "check.sh"), "utf8"), "outside\n");
  assert.equal(fs.readFileSync(path.join(outside, "keep.txt"), "utf8"), "keep\n");
  assert.ok(fs.lstatSync(path.join(lab.root, "scripts")).isDirectory());
  assert.equal(fs.readFileSync(path.join(lab.root, "scripts", "check.sh"), "utf8"), "exit 0\n");
});
