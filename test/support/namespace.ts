// A supervisor in a mount namespace of its own, in which it and its checks may mount.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { fakePi } from "./fake-pi.ts";

const Report = Type.Record(Type.String(), Type.String());

/**
 * Runs `prepare` (shell) and then `body` (TypeScript) in a directory with `root` and `outside`, and returns what
 * `body` reports. Its child claims that it is done after `release()`; `state()` is all that is in `outside`.
 */
export function runInNamespace(t: TestContext, prepare: string, body: string): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-namespace-"));
  t.after(() => {
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const name of ["root", "outside"]) fs.mkdirSync(path.join(dir, name));
  const pi = fakePi(t, `const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(path.join(dir, "go"))})) return;
    clearInterval(timer);
    send(finish(claim)); send(stopped); send(settled);
  }, 10)`);
  const script = path.join(dir, "script.ts");
  fs.writeFileSync(script, `
    import fs from "node:fs";
    import { execFileSync } from "node:child_process";
    import { createSupervisor } from ${JSON.stringify(path.resolve("src/supervisor.ts"))};
    const root = process.cwd() + "/root";
    const outside = process.cwd() + "/outside";
    const state = () => execFileSync("sh", ["-c", "cd outside; find . -printf '%p %y %m\\\\n' | sort; cat d/f || true"], { encoding: "utf8" });
    const release = () => fs.writeFileSync("go", "");
    const report = (found: object) => fs.writeFileSync("report", JSON.stringify(found));
    execFileSync("sh", ["-c", ${JSON.stringify(prepare)}]);
    const supervisor = await createSupervisor({
      stateDir: "state", pi: ${JSON.stringify(pi)}, agents: { a: { model: "m", tools: [] } },
    });
    ${body}
    await supervisor.close();
  `);
  const able = spawnSync("unshare", ["-rm", "mount", "-t", "tmpfs", "none", path.join(dir, "outside")], { encoding: "utf8" });
  assert.equal(able.status, 0, `not tested, for want of a user namespace that may mount: ${able.error?.message ?? able.stderr}`);
  const ran = spawnSync("unshare", ["-rm", process.execPath, script], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  assert.equal(ran.status, 0, `the script in the namespace failed: ${ran.error?.message ?? ran.stderr}`);
  const report: unknown = JSON.parse(fs.readFileSync(path.join(dir, "report"), "utf8"));
  if (!Value.Check(Report, report)) throw new Error(`not a report: ${JSON.stringify(report)}`);
  return report;
}
