import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";
import { endings, parseLines } from "./support/journal.ts";
import { fakePi } from "./support/fake-pi.ts";
import { until } from "./support/lab.ts";

for (const syncNumber of [1, 2, 3, 4, 5, 6, 7]) {
  test(`SIGKILL after journal fsync ${syncNumber} leaves one terminal run without replay`, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-kill-boundary-"));
    const stateDir = path.join(directory, "state");
    const root = path.join(directory, "root");
    const home = path.join(directory, "home");
    const temp = path.join(directory, "tmp");
    const agentDir = path.join(directory, "agent");
    for (const item of [root, home, temp, agentDir]) fs.mkdirSync(item);
    fs.writeFileSync(path.join(root, "a.txt"), "old");
    const pi = fakePi(t, "send(finish(claim)); send(stopped); send(settled)");
    const wrapper = path.join(directory, "supervisor.mjs");
    fs.writeFileSync(wrapper, wrapperSource(syncNumber));
    const supervisorProcess = spawn(process.execPath, [wrapper, stateDir, root, ...pi], {
      cwd: directory,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TMPDIR: temp,
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        // The user manager, so checks get their scope and the journal holds no limits note to shift the boundaries.
        ...Object.fromEntries(["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"].flatMap((name) => { const value = process.env[name]; return value ? [[name, value]] : []; })),
      },
      stdio: "ignore",
    });
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const exit = await waitForExit(supervisorProcess, 20_000);
    assert.equal(exit.signal, "SIGKILL", `the supervisor did not stop at fsync ${syncNumber}`);
    const journalDir = path.join(stateDir, "journal");
    const originalFile = path.join(journalDir, fs.readdirSync(journalDir)[0] ?? "");
    const originalText = fs.readFileSync(originalFile, "utf8");
    const originalRecords = parseLines(originalText);
    const accepted = originalRecords.find((record) => record.type === "run_accepted");

    const successor = await createSupervisor({ stateDir, agents: {} });
    t.after(() => successor.close());
    if (syncNumber === 1) {
      assert.equal(successor.list().length, 0, "a run appeared before durable acceptance");
      await successor.close();
      return;
    }
    assert.ok(accepted?.run, "the selected boundary follows durable acceptance");
    const restored = successor.list().find((run) => run.id === accepted.run);
    assert.ok(restored);
    const expected = syncNumber >= 6 ? "done" : "interrupted";
    assert.equal(restored.state, expected, `sync ${syncNumber} inferred an ending from an incomplete run`);
    await successor.close();
    const finalText = fs.readdirSync(journalDir).sort().map((name) => fs.readFileSync(path.join(journalDir, name), "utf8")).join("");
    assert.deepEqual(endings(finalText, accepted.run), [expected]);

    if (syncNumber === 3) {
      const started = originalRecords.find((record) => record.type === "child_started");
      assert.ok(started);
      const pid = started.process?.pid;
      assert.ok(pid !== undefined);
      await until(() => fs.existsSync(`/proc/${pid}`) ? undefined : true, "the exact leftover child to exit", 5000);
    }
  });
}

function waitForExit(child: ReturnType<typeof spawn>, milliseconds: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ code: null, signal: null }), milliseconds);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function wrapperSource(target: number): string {
  const supervisorPath = path.resolve("src/supervisor.ts");
  return `
    import fs from "node:fs";
    import { open } from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [stateDir, root, ...pi] = process.argv.slice(2);
    const probe = await open("/dev/null", "r");
    const prototype = Reflect.getPrototypeOf(probe);
    const realSync = prototype.sync;
    await probe.close();
    let count = 0;
    Object.defineProperty(prototype, "sync", { configurable: true, async value(...args) {
      await realSync.apply(this, args);
      const file = fs.readlinkSync("/proc/self/fd/" + this.fd);
      if (!file.endsWith(".jsonl")) return;
      count += 1;
      if (count === ${target}) process.kill(process.pid, "SIGKILL");
    }});
    syncBuiltinESMExports();
    const { createSupervisor } = await import(${JSON.stringify(supervisorPath)});
    const supervisor = await createSupervisor({
      stateDir,
      agents: { writer: { model: "fake/fake", tools: ["read", "write", "edit", "ls"] } },
      pi,
      env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
    });
    const { id } = await supervisor.spawn({ agent: "writer", task: "test", root, check: { command: ["true"] } });
    await supervisor.wait([id]);
    await supervisor.close();
  `;
}
