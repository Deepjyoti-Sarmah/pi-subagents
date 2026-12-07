// A child may write only its agent folder, unless the supervisor names extra writable paths (the live trial's shared auth folder).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createLab, within } from "./support/lab.ts";

const HANG = () => ({ hang: true }) as const;
// Writes a probe beside auth.json's real file, then exits without taking the prompt.
const PROBE = ["sh", "-c", 'exec <&-; touch "$(dirname "$(readlink -f "$PI_CODING_AGENT_DIR/auth.json")")/probe"; exit 3'];

function linkAuth(dir: string): string {
  const shared = path.join(dir, "shared-auth");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "auth.json"), "{}", { mode: 0o600 });
  fs.symlinkSync(path.join(shared, "auth.json"), path.join(dir, "agent", "auth.json"));
  return shared;
}

async function runOnce(lab: Awaited<ReturnType<typeof createLab>>): Promise<void> {
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "wait", 20_000);
}

test("a child cannot write the folder a linked auth.json points into", async (t) => {
  const lab = await createLab(t, HANG, { pi: PROBE });
  const shared = linkAuth(lab.dir);
  await runOnce(lab);
  assert.equal(fs.existsSync(path.join(shared, "probe")), false, "the linked folder was writable");
});

test("a child can write a folder the supervisor names as writable", async (t) => {
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-shared-auth-")));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shared, "auth.json"), "{}", { mode: 0o600 });
  const lab = await createLab(t, HANG, { pi: PROBE, containment: { writablePaths: [shared] } });
  fs.symlinkSync(path.join(shared, "auth.json"), path.join(lab.dir, "agent", "auth.json"));
  await runOnce(lab);
  assert.equal(fs.existsSync(path.join(shared, "probe")), true, "the named folder was not writable");
});

// The child gets an empty TMPDIR. An agent folder or writable path under TMPDIR must still show through it.
const SEES_AGENT = ["sh", "-c", 'exec <&-; test -f "$PI_CODING_AGENT_DIR/models.json" && touch "$PI_CODING_AGENT_DIR/seen"; exit 3'];

test("an agent folder under TMPDIR stays visible and writable to the child", async (t) => {
  const lab = await createLab(t, HANG, { pi: SEES_AGENT, wantedEnv: { TMPDIR: os.tmpdir() } });
  await runOnce(lab);
  assert.equal(fs.existsSync(path.join(lab.dir, "agent", "seen")), true, "the empty TMPDIR hid the agent folder");
});

test("a writable path under TMPDIR stays writable to the child", async (t) => {
  const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-shared-auth-")));
  t.after(() => fs.rmSync(shared, { recursive: true, force: true }));
  fs.writeFileSync(path.join(shared, "auth.json"), "{}", { mode: 0o600 });
  const lab = await createLab(t, HANG, { pi: PROBE, wantedEnv: { TMPDIR: os.tmpdir() }, containment: { writablePaths: [shared] } });
  fs.symlinkSync(path.join(shared, "auth.json"), path.join(lab.dir, "agent", "auth.json"));
  await runOnce(lab);
  assert.equal(fs.existsSync(path.join(shared, "probe")), true, "the empty TMPDIR hid the writable path");
});
