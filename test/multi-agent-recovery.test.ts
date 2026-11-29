import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSupervisor } from "../src/supervisor.ts";

const BOUNDARIES = [
  "writer_queued",
  "writer_lease_acquired",
  "writer_copy_planned",
  "writer_copy_created",
  "writer_integration_started",
  "writer_integration_checked",
  "writer_lease_released",
  "writer_ended",
];

for (const boundary of BOUNDARIES) {
  test(`restart reconciles a writer killed after durable ${boundary}`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-recovery-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const repository = path.join(dir, "repo");
    const storage = path.join(dir, "writers");
    const stateDir = path.join(dir, "state");
    await fs.mkdir(repository);
    await fs.mkdir(storage);
    execFileSync("git", ["init", "-b", "main", repository]);
    execFileSync("git", ["-C", repository, "config", "user.name", "test"]);
    execFileSync("git", ["-C", repository, "config", "user.email", "test@example.invalid"]);
    await fs.writeFile(path.join(repository, "shared.txt"), "value=base\n");
    execFileSync("git", ["-C", repository, "add", "shared.txt"]);
    execFileSync("git", ["-C", repository, "commit", "-m", "base"]);

    const wrapper = path.join(dir, "writer-supervisor.mjs");
    await fs.writeFile(wrapper, wrapperSource());
    const child = spawn(process.execPath, [wrapper, stateDir, repository, storage, boundary], {
      cwd: path.resolve("."),
      env: { PATH: process.env.PATH ?? "", HOME: os.homedir(), TMPDIR: os.tmpdir() },
      stdio: "ignore",
    });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const exit = await waitForExit(child, 20_000);
    assert.equal(exit.signal, "SIGKILL", `the seam did not kill at ${boundary}`);

    const options = coordinatorOptions(repository, storage);
    const recovered = await createSupervisor({ stateDir, agents: {} });
    const coordinator = recovered.multiAgent(options);
    t.after(async () => { await coordinator.close(); await recovered.close(); });
    const abandoned = await coordinator.listAbandoned();
    const records = (await Promise.all((await fs.readdir(path.join(stateDir, "journal"))).map(async (name) =>
      (await fs.readFile(path.join(stateDir, "journal", name), "utf8")).split("\n").filter(Boolean)))).flat();
    const relevant = records.filter((line) => line.includes('"type":"writer_'));
    assert.ok(relevant.some((line) => line.includes('"type":"writer_ended"') && line.includes('"state":"interrupted"'))
      || boundary === "writer_ended" && relevant.some((line) => line.includes('"type":"writer_ended"')),
    `restart did not record the interrupted writer after ${boundary}`);
    if (boundary !== "writer_lease_released" && boundary !== "writer_ended") {
      assert.ok(relevant.some((line) => line.includes('"type":"writer_lease_released"') && line.includes('"recovered":true')),
        `restart did not durably release the writer lease after ${boundary}`);
    } else {
      assert.ok(relevant.some((line) => line.includes('"type":"writer_lease_released"')),
        `the writer lease release was not durable after ${boundary}`);
    }
    if (["writer_copy_created", "writer_integration_started"].includes(boundary)) {
      assert.equal(abandoned.length, 1, `the unmerged writer copy was not retained after ${boundary}`);
      const expected = boundary === "writer_copy_created" ? "value=base\n" : "value=changed\n";
      assert.equal(await fs.readFile(path.join(abandoned[0] ?? "", "shared.txt"), "utf8"), expected);
    }
    if (boundary === "writer_integration_checked" || boundary === "writer_lease_released" || boundary === "writer_ended") {
      assert.deepEqual(abandoned, [], `an integrated writer was incorrectly reported abandoned after ${boundary}`);
    }
    if (boundary === "writer_integration_checked" || boundary === "writer_lease_released" || boundary === "writer_ended") {
      assert.equal(execFileSync("git", ["-C", repository, "show", "results/recovery:shared.txt"], { encoding: "utf8" }), "value=changed\n");
    }
    if (boundary === "writer_integration_started") {
      assert.throws(() => execFileSync("git", ["-C", repository, "show", "results/recovery:shared.txt"], { encoding: "utf8" }));
    }
  });
}

function coordinatorOptions(repository: string, storage: string) {
  return {
    repository,
    storage,
    resultBranch: "results/recovery",
    capacity: 1,
    maxDiskBytes: 100_000,
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  };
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
    const [stateDir, repository, storage, boundary] = process.argv.slice(2);
    const probe = await open("/dev/null", "r");
    const prototype = Reflect.getPrototypeOf(probe);
    const realSync = prototype.sync;
    await probe.close();
    Object.defineProperty(prototype, "sync", { configurable: true, async value(...args) {
      await realSync.apply(this, args);
      const file = fs.readlinkSync("/proc/self/fd/" + this.fd);
      if (!file.endsWith(".jsonl")) return;
      const journal = fs.readFileSync(file, "utf8");
      if (journal.includes('"type":"' + boundary + '"')) process.kill(process.pid, "SIGKILL");
    }});
    syncBuiltinESMExports();
    const { createSupervisor } = await import(${JSON.stringify(supervisorPath)});
    const supervisor = await createSupervisor({ stateDir, agents: {} });
    const coordinator = supervisor.multiAgent({
      repository, storage, resultBranch: "results/recovery", capacity: 1, maxDiskBytes: 100000,
      check: { command: [process.execPath, "-e", "process.exit(0)"] },
    });
    await coordinator.submit({ diskBytes: 100, resources: ["database:test"] }, async (workspace) => {
      fs.writeFileSync(workspace.directory + "/shared.txt", "value=changed\\n");
    });
    await coordinator.close();
    await supervisor.close();
  `;
}
