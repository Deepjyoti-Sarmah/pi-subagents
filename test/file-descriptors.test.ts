// What happens when the supervisor has too few file descriptors left to start a process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { claimingPi } from "./support/fake-pi.ts";

const Told = Type.Object({ states: Type.Array(Type.String()), reason: Type.String(), endings: Type.Number() });

/** Takes all descriptors but two while the program `crowded` is started for the first time. Then runs a second assignment. */
const SCRIPT = `
  import childProcess from "node:child_process";
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  const [supervisorFile, crowded, root, ...pi] = process.argv.slice(2);
  const spawn = childProcess.spawn;
  let crowdings = 0;
  childProcess.spawn = (...args) => {
    const command = Array.isArray(args[1]) ? args[1] : [];
    const target = args[0] === crowded || command.includes(crowded); // wrapped in a scope and bwrap, or bare
    if (!target || crowdings++ > 0) return spawn(...args);
    const held = [];
    try { for (;;) held.push(fs.openSync("/dev/null")); } catch { /* none is left */ }
    for (const fd of held.splice(-2)) fs.closeSync(fd);
    try { return spawn(...args); } finally { for (const fd of held) fs.closeSync(fd); }
  };
  syncBuiltinESMExports();
  const { createSupervisor } = await import(supervisorFile);
  const supervisor = await createSupervisor({ stateDir: "state", pi, agents: { a: { model: "m", tools: [] } } });
  const judged = async () => {
    const { id } = await supervisor.spawn({ agent: "a", task: "t", root, check: { command: ["/usr/bin/true"], timeoutMs: 10000 } });
    const [run] = await supervisor.wait([id], { timeoutMs: 15000 });
    return run;
  };
  const [first, second] = [await judged(), await judged()];
  await supervisor.close();
  const journal = fs.readFileSync("state/journal/" + fs.readdirSync("state/journal")[0], "utf8");
  const endings = journal.split("\\n").filter((line) => line.includes('"run_ended"') && line.includes(first.id)).length;
  console.log(JSON.stringify({ states: [first.state, second.state], reason: first.reason ?? "", endings, crowdings }));
`;

const CROWDED: [string, (pi: string) => string, string, RegExp][] = [
  ["pi", (pi) => pi, "failed", /could not start.*EMFILE/],
  ["a check", () => "/usr/bin/true", "unverified", /could not start.*EMFILE/],
  ["the copying of a root", () => "cp", "unverified", /could not be frozen.*EMFILE/],
];
for (const [what, program, state, reason] of CROWDED) {
  test(`too few file descriptors for ${what} end the run exactly once, and the supervisor lives`, (t) => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-crowded-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "root"));
    const script = path.join(dir, "script.mjs");
    fs.writeFileSync(script, SCRIPT);
    const [node = "", pi = ""] = claimingPi(t);
    const command = [process.execPath, script, path.resolve("src/supervisor.ts"), program(node), path.join(dir, "root"), node, pi];
    const ran = spawnSync("sh", ["-c", 'ulimit -n 256; exec "$@"', "sh", ...command], { cwd: dir, encoding: "utf8", timeout: 50_000 });
    assert.equal(ran.status, 0, `the supervisor died: ${ran.stderr}`);
    const told = Value.Parse(Told, JSON.parse(ran.stdout));
    assert.deepEqual(told.states, [state, "done"]);
    assert.match(told.reason, reason);
    assert.equal(told.endings, 1);
  });
}
