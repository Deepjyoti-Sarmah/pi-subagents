import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AgentType, Assignment } from "../src/supervisor.ts";
import { createLab, read, sh, within, writeThenFinish, type Lab } from "./support/lab.ts";

const REFUSED: [string, (lab: Lab) => Partial<Assignment>, RegExp][] = [
  ["an unknown agent type", () => ({ agent: "wizard" }), /agent type/],
  ["an empty task", () => ({ task: "  " }), /task/],
  ["a root that does not exist", (lab) => ({ root: path.join(lab.dir, "none") }), /root/],
  ["a root that is a file", (lab) => ({ root: path.join(lab.root, "a.txt") }), /root/],
  ["a root that contains the state directory", (lab) => ({ root: lab.dir }), /state directory/],
  ["a scope that leaves the root", () => ({ scope: ["../elsewhere"] }), /scope/],
  ["an empty check command", () => ({ check: { command: [] } }), /check/],
  ["a check timeout that is not a duration", () => ({ check: { command: ["true"], timeoutMs: 0 } }), /timeoutMs/],
  ["more scope than a child can be told", () => ({ scope: Array.from({ length: 70 }, () => "x".repeat(1000)) }), /scope has 70000 bytes/],
  ["a check argument that no process can be given", () => ({ check: { command: ["true", "x".repeat(131_072)] } }), /check/],
  ["a root that is longer than a path can be", () => ({ root: `/${"x".repeat(4096)}` }), /root/],
  ["a wall limit that a timer cannot hold", () => ({ limits: { wallMs: 2 ** 31 } }), /wallMs/],
];
for (const [why, bad, complaint] of REFUSED) {
  test(`spawn refuses ${why}, and starts nothing`, async (t) => {
    const lab = await createLab(t, () => ({ hang: true }));
    await assert.rejects(lab.supervisor.spawn(lab.assignment(bad(lab))), complaint);
    assert.deepEqual(lab.supervisor.list(), []);
    assert.deepEqual(lab.processes(), []);
  });
}

test("an agent type with a tool the supervisor does not know is refused", async (t) => {
  const shell: AgentType = { model: "fake/fake", tools: ["read"] };
  Reflect.set(shell, "tools", ["bash"]); // as a caller without types could
  await assert.rejects(createLab(t, () => ({ hang: true }), { agents: { shell } }), /bash/);
});

test("a root named through a symlink is guarded by its real path", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const link = path.join(lab.dir, "link");
  fs.symlinkSync(lab.root, link);
  const { id } = await lab.supervisor.spawn(lab.assignment({ root: link, check: sh("cat a.txt") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.root, lab.root);
});

test("wait gives up at its own deadline or signal without touching the run", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id], { timeoutMs: 100 }), "wait");
  assert.match(run?.state ?? "", /^(starting|running)$/);
  await assert.rejects(lab.supervisor.wait([id], { signal: AbortSignal.abort(new Error("enough")) }), /enough/);
  await within(lab.provider.arrived(0), "the run carries on");
});

test("a run id nobody was given is an error everywhere", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const other = await createLab(t, () => ({ hang: true }));
  const { id: stranger } = await other.supervisor.spawn(other.assignment());
  assert.equal(other.supervisor.check(stranger).id, stranger);
  assert.throws(() => lab.supervisor.check(stranger), /unknown run/);
  await assert.rejects(lab.supervisor.wait([stranger]), /unknown run/);
  await assert.rejects(lab.supervisor.cancel([stranger]), /unknown run/);
});

test("two runs are independent, and their checks run one at a time", async (t) => {
  const lab = await createLab(t, (request) => {
    const turn = request.messages.filter((m) => m.role === "assistant").length;
    return writeThenFinish("good")({ ...request, n: turn });
  });
  const second = path.join(lab.dir, "second");
  fs.mkdirSync(second);
  const check = sh("sleep 0.7");
  const active = new Set<number>();
  let most = 0;
  const observeChecks = () => {
    const matching = lab.processes().filter((process) =>
      process.command.includes("bwrap") && process.command.includes("sleep 0.7"));
    // bwrap --unshare-pid forks its own namespace copy with the same command line: count each check once, by its top.
    const pids = new Set(matching.map((process) => process.pid));
    const checks = matching.filter((process) => !pids.has(parentOf(process.pid)));
    for (const process of checks) active.add(process.pid);
    most = Math.max(most, checks.length);
  };
  const observe = setInterval(() => {
    observeChecks();
  }, 10);
  t.after(() => clearInterval(observe));
  const ids = await Promise.all(
    [lab.root, second].map(async (root) => (await lab.supervisor.spawn(lab.assignment({ root, check }))).id),
  );
  const runs = await within(lab.supervisor.wait(ids), "wait");
  observeChecks();
  clearInterval(observe);
  assert.deepEqual(runs.map((r) => r.state), ["done", "done"], JSON.stringify(runs));
  assert.equal(active.size, 2, "both checks ran");
  assert.equal(most, 1, "checks overlapped");
  assert.deepEqual(runs.map((r) => r.root), [lab.root, second]);
  assert.equal(read(second, "a.txt"), "good");
});

test("snapshots are copies, and a listener that throws or unsubscribes harms nobody", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const heard: string[] = [];
  lab.supervisor.subscribe(() => { throw new Error("bad listener"); });
  const unsubscribe = lab.supervisor.subscribe(() => assert.fail("unsubscribed"));
  unsubscribe();
  lab.supervisor.subscribe((run) => { heard.push(run.state); run.state = "done"; });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.supervisor.wait([id]), "wait");
  assert.deepEqual(heard, ["running", "judging", "unverified"]);
  assert.equal(lab.supervisor.check(id).state, "unverified");
});

test("an optional request budget is accepted by the public assignment interface", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id, reused } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 4 } }));
  assert.equal(reused, false);
  await within(lab.provider.arrived(0), "first request");
  const [run] = await lab.supervisor.cancel([id]);
  assert.equal(run?.state, "cancelled");
});

const BAD_AGENTS: [string, AgentType][] = [
  ["a model name that is too long", { model: "x".repeat(257), tools: ["read"] }],
  ["the same tool twice", { model: "fake/fake", tools: ["read", "read"] }],
];
for (const [what, agent] of BAD_AGENTS) {
  test(`an agent type with ${what} is refused`, async (t) => {
    await assert.rejects(createLab(t, () => ({ hang: true }), { agents: { writer: agent } }), /agent type writer/);
  });
}

for (const timeoutMs of [2 ** 31, -1, 1.5, Number.NaN, Infinity]) {
  test(`wait refuses ${timeoutMs} as a timeout`, async (t) => {
    const lab = await createLab(t, () => ({ hang: true }));
    const { id } = await lab.supervisor.spawn(lab.assignment());
    await assert.rejects(lab.supervisor.wait([id], { timeoutMs }), /timeoutMs/);
  });
}

test("wait rejects at once when its signal aborts, and the run goes on", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const stop = new AbortController();
  const waiting = lab.supervisor.wait([id], { signal: stop.signal });
  setTimeout(() => stop.abort(new Error("enough")), 50);
  await assert.rejects(within(waiting, "abort", 5000), /enough/);
  assert.match(lab.supervisor.check(id).state, /starting|running/);
});

test("an admitted assignment is a copy: changing the given one changes nothing", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const given = lab.assignment({ check: sh("true"), scope: ["a.txt"] });
  const spawned = lab.supervisor.spawn(given);
  given.check = sh("false");
  given.task = "other";
  given.scope?.splice(0, 1, "elsewhere");
  const { id } = await spawned;
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.task, "change a.txt");
});

const MOUNTS: [string, string, string, RegExp][] = [
  ["the state directory itself", "state", "root", /contains|inside/],
  ["a directory that holds the state directory", ".", "root", /contains/],
  ["the directory of the frozen copies", "state/frozen", "root", /inside/],
  ["the directory of the assignments", "state/assignments", "root", /inside/],
  ["the journal", "state/journal", "root", /inside/],
];
for (const [what, from, to, reason] of MOUNTS) {
  test(`a root that is, by a bind mount, ${what} is refused`, async (t) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-mount-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.mkdirSync(path.join(dir, "root"));
    const script = path.join(dir, "script.ts");
    fs.writeFileSync(script, `
      import fs from "node:fs";
      import { execFileSync } from "node:child_process";
      import { createSupervisor } from ${JSON.stringify(path.resolve("src/supervisor.ts"))};
      const supervisor = await createSupervisor({ stateDir: "state", pi: ["/bin/false"], agents: { a: { model: "m", tools: [] } } });
      fs.mkdirSync("state/assignments", { recursive: true });
      execFileSync("mount", ["--bind", process.argv[2], process.argv[3]]);
      const root = process.cwd() + "/root";
      console.log(await supervisor.spawn({ agent: "a", task: "t", root }).then(() => "accepted", (error) => error.message));
      await supervisor.close();
    `);
    const able = spawnSync("unshare", ["-rm", "mount", "-t", "tmpfs", "none", path.join(dir, "root")], { encoding: "utf8" });
    assert.equal(able.status, 0, `not tested, for want of a user namespace that may mount: ${able.error?.message ?? able.stderr}`);
    const ran = spawnSync("unshare", ["-rm", process.execPath, script, from, to], { cwd: dir, encoding: "utf8" });
    assert.equal(ran.status, 0, `the script in the namespace failed: ${ran.error?.message ?? ran.stderr}`);
    assert.match(ran.stdout, reason, ran.stderr);
  });
}

function parentOf(pid: number): number {
  try { return Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[1]); } catch { return 0; }
}
