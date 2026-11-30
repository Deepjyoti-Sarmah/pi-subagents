import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { fakePi } from "./support/fake-pi.ts";
import { endings, journalFile, parseLines } from "./support/journal.ts";
import { createLab, read, sh, until, within, writeThenFinish, type Lab } from "./support/lab.ts";

const endingsInJournal = (lab: Lab, id: string): string[] => endings(read(journalFile(lab.stateDir)), id);

test("a child that stops without calling finish is failed", async (t) => {
  const lab = await createLab(t, () => ({ text: "all done!" }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /without calling finish/);
});

test("cancel racing a finish claim during its check records one cancelled ending", async (t) => {
  const lab = await createLab(t, () => ({
    calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]],
  }));
  const claimSeen = Promise.withResolvers<void>();
  const unsubscribe = lab.supervisor.subscribe((snapshot) => {
    if (snapshot.claim) claimSeen.resolve();
  });
  t.after(unsubscribe);
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("sleep 10") }));
  await within(claimSeen.promise, "finish claim");
  await until(() => lab.processes().find(({ command }) => command.includes("sleep 10")), "check process");
  const [cancelled] = await within(lab.supervisor.cancel([id]), "cancel");
  assert.equal(cancelled?.state, "cancelled");
  assert.deepEqual(endingsInJournal(lab, id), ["cancelled"]);
});

test("text without finish gets three reminders before failure", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 4
    ? { text: "still working" }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.equal(lab.provider.requests.length, 4);
});

test("a rejected finish receives check output and can be repaired", async (t) => {
  const lab = await createLab(t, ({ n }) => {
    if (n === 0) return { calls: [["write", { path: "a.txt", content: "bad" }]] };
    if (n === 1) return { calls: [["finish", { status: "done", summary: "wrote a.txt", evidence: "none" }]] };
    if (n === 2) return { calls: [["write", { path: "a.txt", content: "good" }]] };
    return { calls: [["finish", { status: "done", summary: "fixed a.txt", evidence: "none" }]] };
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("grep -q good a.txt") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(lab.provider.requests.length, 4);
  assert.match(lab.provider.requests[2]?.messages.map((message) => message.text).join("\n") ?? "", /check failed/);
});

test("repair attempts stop after two rejections", async (t) => {
  const lab = await createLab(t, ({ n }) => n % 2 === 0
    ? { calls: [["write", { path: "a.txt", content: `bad-${n}` }]] }
    : { calls: [["finish", { status: "done", summary: "wrote a.txt", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("grep -q good a.txt") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.equal(run?.check?.outcome, "failed");
  assert.equal(lab.provider.requests.length, 6);
});

test("a provider error is failed with the provider's reason", async (t) => {
  const lab = await createLab(t, () => ({ status: 401 }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /injected provider error/);
  assert.equal(lab.provider.requests.length, 1);
});

test("a provider error after text gets no further reminder", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { text: "still working" }
    : n === 1
      ? { status: 401 }
      : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /injected provider error/);
  assert.equal(lab.provider.requests.length, 2);
});

test("an empty response is bounded by the reminder limit", async (t) => {
  const lab = await createLab(t, () => ({ text: "" }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.equal(lab.provider.requests.length, 4);
});

test("a malformed tool argument is retried by pi and can reach a valid finish", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { rawCall: ["finish", "{"] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(lab.provider.requests.length, 2);
});

test("three malformed tool-argument retries fail without a request budget", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 4
    ? { rawCall: ["finish", "{"] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /three consecutive malformed tool arguments/);
  assert.equal(lab.provider.requests.length, 3);
});

test("three malformed tool calls in one message fail immediately", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0
    ? { rawCalls: [["finish", "{"], ["finish", "["], ["finish", "null"]] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /three consecutive malformed tool arguments/);
  assert.equal(lab.provider.requests.length, 1);
});

test("a truncated provider stream ends failed after pi's retries", async (t) => {
  const lab = await createLab(t, () => ({ truncated: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /ended without|request failed/i);
  assert.equal(lab.provider.requests.length, 4);
});

test("a child that dies is crashed", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const [child] = lab.processes();
  assert.ok(child);
  process.kill(child.pid, "SIGKILL");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "crashed");
  assert.match(run?.reason ?? "", /SIGKILL/);
});

test("a run past its wall limit is timed_out and its child is gone", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { wallMs: 2500 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "timed_out");
  assert.match(run?.reason ?? "", /wall limit of 2500 ms/);
  assert.deepEqual(lab.processes(), []);
});

test("the wall limit is the child's: it does not end a check", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("sleep 15.5"), limits: { wallMs: 15_000 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
});

test("a blocked claim without more is blocked, never done", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.summary, "no access");
});

test("a blocked claim is checked before it can end", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.claim?.status, "blocked");
});

test("a blocked claim without a check gets two challenges before ending blocked", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.summary, "no access");
  assert.equal(lab.provider.requests.length, 3);
});

test("plain text after a blocked challenge gets a reminder instead of another challenge", async (t) => {
  const lab = await createLab(t, ({ n }) => n === 0 || n === 2 || n === 4
    ? { calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }
    : { text: "I am still working" });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  const lastUserMessage = lab.provider.requests[4]?.messages.filter((message) => message.role === "user").at(-1)?.text ?? "";
  assert.match(lastUserMessage, /Continue the assignment/);
  assert.doesNotMatch(lastUserMessage, /You reported a blocker/);
});

test("a failing check gives a blocked claim two challenges before ending blocked", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("false") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.summary, "no access");
  assert.equal(run?.check?.outcome, "failed");
  assert.equal(lab.provider.requests.length, 3);
});

test("a blocked claim with an unavailable check is unverified and retained", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("/no/such/command") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "unverified");
  assert.equal(run?.claim?.status, "blocked");
  assert.equal(run?.check?.outcome, "unavailable");
});

test("a request budget warns, forces finish tools, then hard stops after three more requests", async (t) => {
  const lab = await createLab(t, ({ n }) => n >= 6
    ? { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] }
    : { calls: [["read", { path: "a.txt" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /request budget/);
  assert.equal(lab.provider.requests.length, 6);
  const finalMessages = lab.provider.requests[5]?.messages ?? [];
  assert.equal(finalMessages.filter((message) => message.text.includes("soft request budget")).length, 1);
  for (const request of lab.provider.requests.slice(3)) assert.deepEqual(request.tools, ["finish"]);
});

test("the supervisor hard-stops from reported request endings without adapter limit policy", async (t) => {
  const lab = await createLab(t, () => ({ calls: [["read", { path: "a.txt" }]] }));
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /request budget of 2 was exhausted/);
  assert.equal(lab.provider.requests.length, 6);
});

test("a finish on the last hard-budget request is accepted and checked", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 5
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true"), limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(run?.check?.outcome, "passed");
  assert.equal(lab.provider.requests.length, 6);
});

test("an invalid finish on the hard-limit request cannot bypass the request budget", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 5
    ? { calls: [["read", { path: "a.txt" }]] }
    : n === 5
      ? { calls: [["finish", { status: "bogus", summary: "finished", evidence: "none" }]] }
      : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /request budget of 2 was exhausted/);
  assert.equal(lab.provider.requests.length, 6);
});

test("a malformed finish on the hard-limit request ends for the request budget", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 5
    ? { calls: [["read", { path: "a.txt" }]] }
    : n === 5
      ? { rawCall: ["finish", "{"] }
      : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.match(run?.reason ?? "", /request budget of 2 was exhausted/);
  assert.equal(lab.provider.requests.length, 6);
});

test("a finish with another tool call allows at most one follow-up request", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 5
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }], ["read", { path: "a.txt" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true"), limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(lab.provider.requests.length, 7);
  assert.equal(run?.state, "done");
  assert.equal(run?.check?.outcome, "passed");
});

test("a valid finish with a read is bounded without a request budget", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 2
    ? { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }], ["read", { path: "a.txt" }]] }
    : { text: "continuing" });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(lab.provider.requests.length, 1);
  assert.equal(run?.state, "done");
});

test("malformed tool arguments reset after a valid tool call", async (t) => {
  const lab = await createLab(t, ({ n }) => {
    if (n === 0 || n === 1 || n === 3 || n === 4) return { rawCall: ["finish", "{"] };
    if (n === 2) return { calls: [["read", { path: "a.txt" }]] };
    return { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] };
  });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.equal(lab.provider.requests.length, 6);
});

test("a forced finish rejected by its check gets no repair", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 3
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "done", summary: "finished", evidence: "none" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("false"), limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed");
  assert.equal(run?.check?.outcome, "failed");
  assert.equal(lab.provider.requests.length, 4);
});

test("a forced blocked claim with a failing check ends without another challenge", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 3
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("false"), limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.status, "blocked");
  assert.equal(run?.check?.outcome, "failed");
  assert.equal(lab.provider.requests.length, 4);
});

test("a forced blocked claim without a check ends without a challenge", async (t) => {
  const lab = await createLab(t, ({ n }) => n < 3
    ? { calls: [["read", { path: "a.txt" }]] }
    : { calls: [["finish", { status: "blocked", summary: "no access", evidence: "tried" }]] });
  const { id } = await lab.supervisor.spawn(lab.assignment({ limits: { requests: 2 } }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "blocked");
  assert.equal(run?.claim?.status, "blocked");
  assert.equal(lab.provider.requests.length, 4);
});

test("cancel ends a run as cancelled, exactly once, and returns it ended", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  const announced: string[] = [];
  lab.supervisor.subscribe((run) => announced.push(run.state));
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  const both = await within(Promise.all([lab.supervisor.cancel([id]), lab.supervisor.cancel([id])]), "cancel");
  for (const [run] of both) assert.equal(run?.state, "cancelled");
  assert.deepEqual(lab.processes(), []);
  assert.deepEqual(announced, ["running", "cancelled"]);
  assert.deepEqual(endingsInJournal(lab, id), ["cancelled"]);
});

test("cancelling a run kills a bash grandchild that left its process group", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), {
    pi: fakePi(t, `
      const child = spawn("/bin/sh", ["-c", "exec sleep 25"], {
        detached: true,
        env: { ...process.env, RUN_MARKER: process.cwd() },
        stdio: "ignore",
      });
      fs.writeFileSync(process.cwd() + "/grandchild.pid", String(child.pid));
      `),
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await until(() => lab.processes().find(({ command }) => command.includes("sleep 25")), "bash grandchild");
  assert.ok(lab.processes().some(({ command }) => command.includes("sleep 25")), "positive control: grandchild exists");
  await within(lab.supervisor.cancel([id]), "cancel");
  assert.deepEqual(lab.processes(), [], "a descendant outlived its run");
});

test("spawn refuses when the bwrap namespace is unavailable", async (t) => {
  const control = await createLab(t, () => ({ hang: true }));
  const allowed = await control.supervisor.spawn(control.assignment());
  await within(control.provider.arrived(0), "positive control: contained child starts");
  await within(control.supervisor.cancel([allowed.id]), "positive control cancel");

  const lab = await createLab(t, () => ({ hang: true }), {
    containment: { bwrapPath: "/missing/bwrap" },
  });
  const outcome = await lab.supervisor.spawn(lab.assignment()).then(() => "started", () => "refused");
  assert.equal(outcome, "refused", "containment unavailable must refuse spawn");
  assert.equal(lab.supervisor.list().length, 0, "a refused run entered the supervisor");
  assert.match(read(journalFile(lab.stateDir)), /"type":"containment_refused"/, "refusal was not durable");
});

test("an explicitly allowed uncontained run is recorded", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"), {
    containment: { bwrapPath: "/missing/bwrap", allowUncontained: true },
  });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.claim?.summary, "wrote a.txt", "positive control: the explicitly allowed child completed");
  assert.equal(lab.provider.requests.length, 2, "positive control: the child used the provider");
  assert.match(read(journalFile(lab.stateDir)), /"type":"uncontained_allowed"/, "the opt-in was not durably recorded");
});

test("SIGKILL of the supervisor kills a child's escaped process descendant", async (t) => {
  const marker = randomUUID();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-parent-death-"));
  const root = path.join(dir, "root");
  const agentDir = path.join(dir, "agent");
  const home = path.join(dir, "home");
  const tmp = path.join(dir, "tmp");
  const stateDir = path.join(dir, "state");
  for (const folder of [root, agentDir, home, tmp]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(root, "a.txt"), "old");
  const pi = fakePi(t, `
    spawn("/bin/sh", ["-c", "exec sleep 120"], {
      detached: true,
      env: { ...process.env, RUN_MARKER: process.env.PI_SUBAGENT_TEST_MARKER },
      stdio: "ignore",
    });
    fs.writeFileSync(process.cwd() + "/grandchild.started", "yes");`);
  const entry = pathToFileURL(path.join(process.cwd(), "src/supervisor.ts")).href;
  const script = path.join(dir, "supervisor.mjs");
  fs.writeFileSync(script, `
    import { createSupervisor } from ${JSON.stringify(entry)};
    const supervisor = await createSupervisor({
      stateDir: ${JSON.stringify(stateDir)},
      agents: { writer: { model: "fake/fake", tools: ["read", "write", "edit", "ls"] } },
      pi: ${JSON.stringify(pi)},
      env: {
        HOME: ${JSON.stringify(home)},
        TMPDIR: ${JSON.stringify(tmp)},
        PI_CODING_AGENT_DIR: ${JSON.stringify(agentDir)},
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        PI_SUBAGENT_TEST_MARKER: ${JSON.stringify(marker)},
      },
    });
    await supervisor.spawn({ agent: "writer", task: "change a.txt", root: ${JSON.stringify(root)} });
    process.stdout.write("READY\\n");
  `);
  const supervisorProcess = spawn(process.execPath, [script], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      USER: process.env.USER ?? "",
      LOGNAME: process.env.LOGNAME ?? "",
      SHELL: process.env.SHELL ?? "",
      LANG: process.env.LANG ?? "",
      TMPDIR: tmp,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  supervisorProcess.stdout?.on("data", (data: Buffer) => { stdout += data.toString("utf8"); });
  supervisorProcess.stderr?.on("data", (data: Buffer) => { stderr += data.toString("utf8"); });
  const pid = supervisorProcess.pid;
  const descendants = () => markedProcesses(marker);
  t.after(async () => {
    if (pid !== undefined && supervisorProcess.exitCode === null && supervisorProcess.signalCode === null) {
      try { process.kill(pid, "SIGKILL"); } catch { /* the supervisor exited */ }
    }
    for (const descendant of descendants()) {
      try { process.kill(descendant, "SIGKILL"); } catch { /* the process has exited */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await until(() => stdout.includes("READY") || supervisorProcess.exitCode !== null || supervisorProcess.signalCode !== null, "supervisor startup");
  assert.ok(stdout.includes("READY"), `supervisor startup ended without READY: exit=${supervisorProcess.exitCode} signal=${supervisorProcess.signalCode} stderr=${stderr}`);
  await until(() => fs.existsSync(path.join(root, "grandchild.started")), "grandchild start marker");
  await until(() => descendants().length > 0, "positive control: escaped grandchild is alive", 1000);
  assert.ok(descendants().length > 0, "positive control: the escaped grandchild is alive");
  if (pid === undefined) throw new Error("the supervisor has no pid");
  const exited = new Promise<void>((resolve) => supervisorProcess.once("exit", () => resolve()));
  process.kill(pid, "SIGKILL");
  await within(exited, "supervisor SIGKILL");
  await until(() => descendants().length === 0, "supervisor death reaped child descendants", 1000);
});

test("cancelling an ended run changes nothing", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true") }));
  await within(lab.supervisor.wait([id]), "wait");
  const [run] = await lab.supervisor.cancel([id]);
  assert.equal(run?.state, "done");
  await lab.supervisor.close();
  assert.deepEqual(endingsInJournal(lab, id), ["done"]);
  // The late request is on record as refused, not lost.
  const refused = parseLines(read(journalFile(lab.stateDir))).filter((line) => line.type === "event_refused");
  assert.deepEqual(refused.map((line) => [line.run, line.event]), [[id, "stop_requested"]]);
});

test("pi that cannot start is failed with the reason", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }), { pi: ["/nonexistent/pi"] });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "failed", run?.reason);
  assert.match(run?.reason ?? "", /could not start.*ENOENT/);
});

function markedProcesses(marker: string): number[] {
  const found: number[] = [];
  for (const name of fs.readdirSync("/proc")) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    const readProc = (file: string): string => {
      try { return fs.readFileSync(`/proc/${pid}/${file}`, "utf8"); } catch { return ""; }
    };
    if (readProc("cmdline").replaceAll("\0", " ").includes("sleep 120") && readProc("environ").includes(`RUN_MARKER=${marker}`)) found.push(pid);
  }
  return found;
}
