import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";
import { endings, parseLines } from "./support/journal.ts";
import { until } from "./support/lab.ts";

test("a supervisor crash before child_started kills the contained child tree and restores interrupted", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-start-gap-"));
  const stateDir = path.join(directory, "state");
  const root = path.join(directory, "root");
  const home = path.join(directory, "home");
  const temp = path.join(directory, "tmp");
  const agentDir = path.join(directory, "agent");
  for (const item of [root, home, temp, agentDir]) fs.mkdirSync(item);
  const marker = (name: string) => path.join(root, name);
  const fakePi = path.join(directory, "fake-pi.mjs");
  fs.writeFileSync(fakePi, `
    import { spawn } from "node:child_process";
    import fs from "node:fs";
    import path from "node:path";
    const descendant = spawn(process.execPath, ["-e", "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], 'ready'); setInterval(() => {}, 1000)", path.join(process.cwd(), ".control-grandchild")], { stdio: "ignore" });
    fs.writeFileSync(path.join(process.cwd(), ".control-pi"), "ready");
    process.stdin.resume();
  `);
  const wrapper = path.join(directory, "supervisor.mjs");
  fs.writeFileSync(wrapper, wrapperSource());
  const supervisorProcess = spawn(process.execPath, [wrapper, stateDir, root, fakePi], {
    cwd: directory,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      TMPDIR: temp,
      PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
    },
    stdio: "ignore",
  });
  const knownPids = new Set<number>();
  t.after(() => {
    const supervisorPid = supervisorProcess.pid;
    if (supervisorPid !== undefined && supervisorProcess.exitCode === null && supervisorProcess.signalCode === null) {
      process.kill(supervisorPid, "SIGKILL");
    }
    for (const pid of knownPids) {
      if (fs.existsSync(`/proc/${pid}`)) process.kill(pid, "SIGKILL");
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await until(() => fs.existsSync(marker(".control-pi")) && fs.existsSync(marker(".control-grandchild"))
    && fs.existsSync(marker(".control-journal-gap")), "child tree and pre-journal seam", 20_000);
  const supervisorPid = supervisorProcess.pid;
  if (supervisorPid === undefined) throw new Error("supervisor process did not start");
  const tree = descendants(supervisorPid);
  for (const { pid } of tree) knownPids.add(pid);
  assert.ok(tree.some(({ command }) => command.includes(fakePi)), "positive control: fake pi ran before the journal seam");
  assert.ok(tree.length >= 3, "positive control: the contained child has a descendant process");
  const journalBeforeCrash = journalText(stateDir);
  assert.equal(parseLines(journalBeforeCrash).some((record) => record.type === "child_started"), false,
    "the seam stopped before child_started was appended");

  supervisorProcess.kill("SIGKILL");
  const exit = await waitForExit(supervisorProcess, 10_000);
  assert.equal(exit.signal, "SIGKILL", "the supervisor was killed at the requested boundary");
  const treeGone = await until(
    () => tree.every(({ pid }) => !fs.existsSync(`/proc/${pid}`)) || undefined,
    "the entire contained child process tree to exit", 5000,
  ).then(() => true, () => false);
  assert.equal(treeGone, true, "the child process tree survived its supervisor");

  const successor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => successor.close());
  const records = parseLines(journalText(stateDir));
  const accepted = records.find((record) => record.type === "run_accepted");
  assert.ok(accepted?.run);
  assert.equal(records.some((record) => record.type === "child_started"), false);
  assert.equal(successor.list().find((run) => run.id === accepted.run)?.state, "interrupted");
  await successor.close();
  assert.deepEqual(endings(journalText(stateDir), accepted.run), ["interrupted"]);
});

function journalText(stateDir: string): string {
  const directory = path.join(stateDir, "journal");
  return fs.readdirSync(directory).sort().map((name) => fs.readFileSync(path.join(directory, name), "utf8")).join("");
}

function descendants(parent: number): { pid: number; command: string }[] {
  const found: { pid: number; command: string }[] = [];
  const pending = [parent];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) continue;
    let children = "";
    try { children = fs.readFileSync(`/proc/${current}/task/${current}/children`, "utf8"); } catch { continue; }
    for (const text of children.split(/\s+/).filter(Boolean)) {
      const pid = Number(text);
      if (!Number.isInteger(pid)) continue;
      let command = "";
      try { command = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { continue; }
      found.push({ pid, command });
      pending.push(pid);
    }
  }
  return found;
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

function wrapperSource(): string {
  const supervisorPath = path.resolve("src/supervisor.ts");
  return `
    import fs from "node:fs";
    import { open } from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [stateDir, root, fakePi] = process.argv.slice(2);
    const probe = await open("/dev/null", "r");
    const prototype = Reflect.getPrototypeOf(probe);
    const realAppendFile = prototype.appendFile;
    await probe.close();
    Object.defineProperty(prototype, "appendFile", { configurable: true, async value(data, ...args) {
      if (String(data).includes('"type":"child_started"')) {
        fs.writeFileSync(root + "/.control-journal-gap", "ready");
        await new Promise(() => {});
      }
      return realAppendFile.call(this, data, ...args);
    }});
    syncBuiltinESMExports();
    const { createSupervisor } = await import(${JSON.stringify(supervisorPath)});
    const supervisor = await createSupervisor({
      stateDir,
      agents: { writer: { model: "fake/fake", tools: ["read"] } },
      pi: [process.execPath, fakePi],
      env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
    });
    await supervisor.spawn({ agent: "writer", task: "test", root, check: { command: ["true"] } });
  `;
}
