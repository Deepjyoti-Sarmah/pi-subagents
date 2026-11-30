// How a supervisor treats a state directory it cannot own, cannot write, or loses while it runs. Each case runs in a mount
// namespace of its own, so that it may take flock away, mount a filesystem of another kind, or fill one.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";

const Report = Type.Record(Type.String(), Type.String());

/** Runs `prepare` (shell) and then `body` (TypeScript, with `open`, `attempt` and `report`) in a fresh directory. */
function inNamespace(t: TestContext, prepare: string, body: string): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-state-lock-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const script = path.join(dir, "script.ts");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import { execFileSync } from "node:child_process";
    import { createSupervisor } from ${JSON.stringify(path.resolve("src/supervisor.ts"))};
    const open = () => createSupervisor({ stateDir: "state", agents: {} });
    const attempt = async () => {
      try { const supervisor = await open(); await supervisor.close(); return "opened"; }
      catch (error) { return error instanceof Error ? error.message : String(error); }
    };
    const report = (found: object) => fs.writeFileSync("report", JSON.stringify(found));
    execFileSync("sh", ["-c", ${JSON.stringify(prepare)}]);
    ${body}
  `);
  const able = spawnSync("unshare", ["-rm", "sh", "-c", "mkdir probe && mount -t tmpfs none probe"], { cwd: dir, encoding: "utf8" });
  assert.equal(able.status, 0, `not tested, for want of a user namespace that may mount: ${able.error?.message ?? able.stderr}`);
  const ran = spawnSync("unshare", ["-rm", process.execPath, script], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  assert.equal(ran.status, 0, `the script in the namespace failed: ${ran.error?.message ?? ran.stderr}`);
  const report: unknown = JSON.parse(fs.readFileSync(path.join(dir, "report"), "utf8"));
  if (!Value.Check(Report, report)) throw new Error(`not a report: ${JSON.stringify(report)}`);
  return report;
}

test("a supervisor refuses to start where flock cannot run", (t) => {
  const found = inNamespace(t, "mount --bind /dev/null /usr/bin/flock", "report({ result: await attempt() });");
  assert.match(found.result ?? "", /^could not run flock: /);
});

test("a supervisor refuses a state directory on a filesystem it does not know to be local", (t) => {
  const found = inNamespace(t, "mkdir state && mount -t ramfs none state", "report({ result: await attempt() });");
  assert.equal(found.result, "state directory must be on a supported local filesystem");
});

test("a supervisor refuses a state directory it cannot write", (t) => {
  const found = inNamespace(t, "mkdir state && mount --bind state state && mount -o remount,bind,ro state", `
    report({ result: await attempt(), entries: fs.readdirSync("state").join(",") });
  `);
  // Node's recursive mkdir reports a read-only parent as ENOENT; what matters is that startup fails and writes nothing.
  assert.match(found.result ?? "", /^(EROFS|ENOENT): /);
  assert.equal(found.entries, "");
});

test("a supervisor refuses a state directory that is full", (t) => {
  const found = inNamespace(t, "mkdir state && mount -t tmpfs -o size=64k none state && (head -c 1M /dev/zero > state/fill || true)", `
    report({ result: await attempt() });
  `);
  assert.match(found.result ?? "", /ENOSPC/);
});

test("a second supervisor on an owned state directory is refused until the owner closes", (t) => {
  const found = inNamespace(t, "true", `
    const owner = await open();
    const second = await attempt();
    await owner.close();
    report({ second, after: await attempt() });
  `);
  assert.deepEqual(found, { second: "state directory is already owned", after: "opened" });
});

test("a supervisor whose state directory is replaced journals only into the directory it opened", (t) => {
  const found = inNamespace(t, "true", `
    const first = await open();
    fs.renameSync("state", "old");
    fs.mkdirSync("state");
    const second = await open();
    await first.close();
    await second.close();
    const journal = (dir: string) => fs.readdirSync(dir + "/journal").sort()
      .map((name) => [...fs.readFileSync(dir + "/journal/" + name, "utf8").matchAll(/supervisor_(opened|closed)/g)].map((m) => m[1]).join(" "))
      .join(" | ");
    report({ old: journal("old"), current: journal("state") });
  `);
  assert.deepEqual(found, { old: "opened closed", current: "opened closed" });
});
