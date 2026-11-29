// What a child process may do to the supervisor: not start, lie, send too much, die. Uses scripts in place of pi.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { CLAIM, fakePi } from "./support/fake-pi.ts";
import { createLab, read, sh, until, within, type Lab } from "./support/lab.ts";
import type { AgentType, Assignment, RunSnapshot } from "../src/supervisor.ts";

const HANG = () => ({ hang: true }) as const;
async function ended(lab: Lab, extra: Partial<Assignment> = {}): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment(extra));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  return run;
}

const told = (lab: Lab, type: string) =>
  read(lab.stateDir, "journal", fs.readdirSync(path.join(lab.stateDir, "journal"))[0] ?? "").split("\n").filter((line) => line.includes(`"${type}"`));

const UNSTARTABLE: [string, { pi?: string[]; wantedEnv?: Record<string, string>; agents?: Record<string, AgentType> }][] = [
  ["its command is below a file", { pi: ["/etc/hostname/pi"] }],
  ["its environment is too big", { wantedEnv: { BIG: "x".repeat(200_000) } }],
  ["an argument has a NUL", { agents: { writer: { model: "fake/\0fake", tools: ["read"] } } }],
];
for (const [why, options] of UNSTARTABLE) {
  test(`a child that cannot start because ${why} ends its run, exactly once`, async (t) => {
    const lab = await createLab(t, HANG, options);
    const { id } = await lab.supervisor.spawn(lab.assignment());
    const [run] = await within(lab.supervisor.wait([id]), "wait", 10_000);
    assert.equal(run?.state, "failed");
    assert.match(run?.reason ?? "", /could not start/);
    assert.deepEqual((await lab.supervisor.cancel([id]))[0], run);
    assert.equal(told(lab, "run_ended").length, 1);
    assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "assignments")), []);
  });
}

test("a reason does not tell the environment that a child could not be started with", async (t) => {
  const lab = await createLab(t, HANG, { wantedEnv: { SECRET: "hush-hush\0" } });
  const run = await ended(lab);
  assert.equal(run.state, "failed");
  for (const line of told(lab, "run")) assert.doesNotMatch(line, /hush-hush/, "the journal tells the environment");
  assert.match(run.reason ?? "", /could not start.*NUL/);
});

test("thousands of scope entries reach the child", async (t) => {
  const scope = ["a.txt", ...Array.from({ length: 4000 }, (_, n) => `f${n}`)];
  const lab = await createLab(t, ({ n }) => ({ calls: [n === 0 ? ["write", { path: "f3999", content: "x" }] : ["finish", CLAIM]] }));
  const run = await ended(lab, { scope });
  assert.equal(run.claim?.summary, "s");
  assert.equal(read(lab.root, "f3999"), "x");
});

const NO_CLAIM: [string, string][] = [
  ["whose details are not a claim", 'send(finish({ status: "done" })); send(stopped); send(settled)'],
  ["that failed", "send(finish(claim, true)); send(stopped); send(settled)"],
];
for (const [which, onPrompt] of NO_CLAIM) {
  test(`a finish ${which} claims nothing`, async (t) => {
    const lab = await createLab(t, HANG, { pi: fakePi(t, onPrompt) });
    const run = await ended(lab, { check: sh("true") });
    assert.equal(run.state, "failed");
    assert.match(run.reason ?? "", /without calling finish/);
    assert.equal(run.claim, undefined);
  });
}

test("a prompt that pi refuses ends the run with pi's reason", async (t) => {
  const pi = fakePi(t, 'send({ type: "response", command: "prompt", success: false, error: "no such luck" })');
  const run = await ended(await createLab(t, HANG, { pi }));
  assert.equal(run.state, "failed");
  assert.match(run.reason ?? "", /no such luck/);
});

test("a record that arrives in pieces, even of one character, is read as it was sent", async (t) => {
  const lab = await createLab(t, HANG, {
    pi: fakePi(t, `
      const bytes = Buffer.from(line(finish({ ...claim, summary: "h\\u00e9llo \\u{1f600} \\u2028 end" })));
      let at = 0;
      const timer = setInterval(() => {
        if (at < bytes.length) return process.stdout.write(bytes.subarray(at, ++at));
        clearInterval(timer);
        send(stopped); send(settled);
      }, 1);`),
  });
  assert.equal((await ended(lab)).claim?.summary, "héllo \u{1f600}   end");
});

test("what a child wrote just before it died counts", async (t) => {
  const lab = await createLab(t, HANG, {
    // More than a pipe holds, so that some of it is unread when the process is gone.
    pi: fakePi(t, 'send({ type: "noise", text: "x".repeat(3e6) }); send(finish(claim)); send(stopped); send(settled); process.exit(0)'),
  });
  assert.equal((await ended(lab)).claim?.summary, "s");
});

test("a leftover descendant is killed when its namespace leader exits, before it can write output", async (t) => {
  const lab = await createLab(t, HANG, {
    pi: fakePi(t, `spawn("/bin/sh", ["-c", 'sleep 25; printf "%s\\n" "$1"', "sh", line(finish(claim))], { stdio: ["ignore", "inherit", "inherit"], detached: true });
      process.exit(0);`),
  });
  const run = await ended(lab);
  assert.equal(run.state, "crashed", "a descendant's late RPC output was accepted");
  assert.equal(run.claim, undefined);
  assert.deepEqual(lab.processes().filter(({ command }) => command.includes("sleep 25")), [], "the leftover descendant survived");
});

test("a prompt that pi does not take ends the run with pi's exit", async (t) => {
  const lab = await createLab(t, HANG, { pi: ["sh", "-c", 'exec <&-; touch "$PI_CODING_AGENT_DIR/closed"; sleep 0.3; exit 3'] });
  const closed = path.join(path.dirname(lab.root), "agent", "closed");
  lab.supervisor.subscribe(({ state }) => {
    // Nothing else happens here meanwhile, so the prompt is written next, to nobody, and pi is still there.
    if (state === "running") for (const end = Date.now() + 20_000; !fs.existsSync(closed) && Date.now() < end;);
  });
  const run = await ended(lab);
  assert.ok(fs.existsSync(closed), "control: pi closed its input");
  assert.equal(run.state, "crashed");
  assert.match(run.reason ?? "", /^pi exited/); // with its code, unless the prompt was late
});

test("cancel reaches an unresponsive child through the supervisor", async (t) => {
  const lab = await createLab(t, HANG, { pi: ["sleep", "300"] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await until(() => lab.processes().some(({ command }) => command.includes("sleep 300")), "the unresponsive child");
  const [run] = await within(lab.supervisor.cancel([id]), "cancel");
  assert.equal(run?.state, "cancelled");
  assert.deepEqual(lab.processes(), []);
});

test("a child that sends a record without end is stopped, with a clear reason", async (t) => {
  const lab = await createLab(t, HANG, {
    pi: fakePi(t, 'const part = "x".repeat(1e6); for (let n = 0; n < 40; n++) process.stdout.write(part);'),
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 20_000 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "crashed", "an endless record was not noticed");
  assert.match(run?.reason ?? "", /record of over \d+ bytes/);
  assert.deepEqual(lab.processes(), []);
});

test("a record of many megabytes is read in time that grows with its length", async (t) => {
  const lab = await createLab(t, HANG, {
    pi: fakePi(t, 'send(finish({ ...claim, evidence: "x".repeat(20e6) })); send(stopped); send(settled)'),
  });
  assert.equal((await ended(lab)).claim?.evidence.length, 20e6);
});

test("the root is compared only once the child cannot change it any more", async (t) => {
  const lab = await createLab(t, HANG, {
    pi: fakePi(t, "send(finish(claim)); send(stopped); send(settled)", 'fs.writeFileSync("a.txt", "late")'),
  });
  const run = await ended(lab, { check: sh("true") });
  assert.equal(read(lab.root, "a.txt"), "late"); // control
  assert.equal(run.state, "unverified", "a root that changed after it was judged was called done");
});

test("a child gets nothing of the supervisor's environment but the allowlist and what it was given", async (t) => {
  process.env.UNWANTED_SECRET = "x";
  t.after(() => { delete process.env.UNWANTED_SECRET; });
  const lab = await createLab(t, HANG, {
    wantedEnv: { WANTED: "x" },
    pi: fakePi(t, "send(finish({ ...claim, summary: Object.keys(process.env).sort().join() })); send(stopped); send(settled)"),
  });
  const names = ((await ended(lab)).claim?.summary ?? "").split(",");
  assert.ok(names.includes("PATH") && names.includes("WANTED"));
  const allowed = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "TMPDIR", "PI_CODING_AGENT_DIR", "PI_OFFLINE", "PI_TELEMETRY", "PI_SUBAGENT_CHILD", "WANTED"];
  assert.deepEqual(names.filter((name) => !allowed.includes(name)), []);
});

/** A pi that, when prompted, starts a process that keeps `stdio` for 25 s and then does `then`. Ends that process after `use`. */
async function withEscaped(t: TestContext, stdio: string[], then: string, use: (lab: Lab) => Promise<void>): Promise<void> {
  const pi = fakePi(t, `
    const kept = spawn("/bin/sh", ["-c", "exec sleep 25"], { stdio: ${JSON.stringify(stdio)}, detached: true });
    fs.writeFileSync("escaped.pid", String(kept.pid));
    ${then}`);
  const lab = await createLab(t, HANG, { pi });
  try {
    await use(lab);
  } finally {
    let pid = NaN;
    try { pid = Number(read(`${pi[1]}.pid`)); process.kill(pid, "SIGKILL"); } catch { /* it has ended */ }
    // SIGKILL is not instant: under load the lab's leftover check could still see it. Gone, or a zombie with no command.
    if (Number.isInteger(pid)) await until(() => { try { return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8") === ""; } catch { return true; } }, "the escaped process to end", 10_000);
  }
}

const PIPES: [string, string[]][] = [
  ["standard input", ["inherit", "ignore", "ignore"]],
  ["standard output", ["ignore", "inherit", "ignore"]],
  ["standard error", ["ignore", "ignore", "inherit"]],
];
for (const [pipe, stdio] of PIPES) {
  test(`a run whose pi died ends, though an escaped process holds its ${pipe}`, async (t) => {
    await withEscaped(t, stdio, "process.exit(3)", async (lab) => {
      const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 2000 } }));
      const [run] = await within(lab.supervisor.wait([id]), "the end of a run whose pi died", 10_000);
      assert.equal(run?.state, "crashed");
      assert.match(run?.reason ?? "", /code 3/);
    });
  });
}

const ENDINGS: [string, string, (lab: Lab, id: RunSnapshot["id"]) => Promise<unknown>][] = [
  ["the wall limit", "timed_out", (lab, id) => lab.supervisor.wait([id])],
  ["cancel", "cancelled", (lab, id) => lab.supervisor.cancel([id])],
  ["close", "cancelled", (lab) => lab.supervisor.close()],
];
for (const [what, state, end] of ENDINGS) {
  test(`${what} ends a run promptly, though an escaped process holds its output and errors`, async (t) => {
    await withEscaped(t, ["ignore", "inherit", "inherit"], 'fs.writeFileSync("escaped.ready", "")', async (lab) => {
      const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: what === "the wall limit" ? 2000 : 60_000 } }));
      await until(() => lab.processes().some(({ command }) => command.startsWith("sleep 25")), "the escaped process");
      await within(end(lab, id), `ending by ${what}`, 10_000);
      assert.equal(lab.supervisor.check(id).state, state);
    });
  });
}
