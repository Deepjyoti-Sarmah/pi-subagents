import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createSupervisor, createWriterIntegrator, createWriterScheduler, createWriterWorkspace, listAbandonedWriterCopies } from "../src/supervisor.ts";
import { gate, within } from "./support/lab.ts";

test("writer capacity is reserved before work starts and queued cancellation advances FIFO", async () => {
  const scheduler = createWriterScheduler({ capacity: 1, maxDiskBytes: 100 });
  const firstGate = gate();
  const firstStarted = gate();
  const secondStarted = gate();
  const order: string[] = [];
  const first = scheduler.submit({ diskBytes: 40 }, async () => {
    order.push("first");
    firstStarted.open();
    await firstGate.opened;
    return "first";
  });
  await within(firstStarted.opened, "first writer starts");
  const abort = new AbortController();
  const cancelled = scheduler.submit({ diskBytes: 40, signal: abort.signal }, async () => {
    order.push("cancelled");
    return "cancelled";
  });
  const second = scheduler.submit({ diskBytes: 40 }, async () => {
    order.push("second");
    secondStarted.open();
    return "second";
  });
  abort.abort(new Error("cancel queued writer"));
  await assert.rejects(cancelled, /cancel queued writer/);
  firstGate.open();
  assert.equal(await first, "first");
  await within(secondStarted.opened, "next FIFO writer starts");
  assert.equal(await second, "second");
  assert.deepEqual(order, ["first", "second"]);
  await scheduler.close();
});

test("a concurrent writer cannot pass the capacity reservation", async () => {
  const scheduler = createWriterScheduler({ capacity: 1, maxDiskBytes: 100 });
  const release = gate();
  const started = gate();
  let secondDidStart = false;
  const first = scheduler.submit({ diskBytes: 10 }, async () => {
    await release.opened;
  });
  const second = scheduler.submit({ diskBytes: 10 }, async () => {
    secondDidStart = true;
    started.open();
  });
  await Promise.resolve();
  assert.equal(secondDidStart, false);
  release.open();
  await first;
  await within(started.opened, "second writer starts after capacity releases");
  await second;
  await scheduler.close();
});

test("capacity holds once every pending callback has run, not just the first microtask", async () => {
  const scheduler = createWriterScheduler({ capacity: 1, maxDiskBytes: 100 });
  const release = gate();
  let running = 0;
  let mostRunning = 0;
  const work = async () => {
    running += 1;
    mostRunning = Math.max(mostRunning, running);
    await release.opened;
    running -= 1;
  };
  const writers = [scheduler.submit({ diskBytes: 10 }, work), scheduler.submit({ diskBytes: 10 }, work)];
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(mostRunning, 1, "a second writer started while the first held the only slot");
  release.open();
  await Promise.all(writers);
  assert.equal(mostRunning, 1);
  await scheduler.close();
});

test("named resources are exclusive and a blocked FIFO head holds up later work", async () => {
  const scheduler = createWriterScheduler({ capacity: 2, maxDiskBytes: 100 });
  const held = gate();
  const firstStarted = gate();
  const laterStarted = gate();
  let laterDidStart = false;
  const first = scheduler.submit({ diskBytes: 30, resources: ["database"] }, async () => {
    firstStarted.open();
    await held.opened;
  });
  await within(firstStarted.opened, "first lease holder starts");
  const head = scheduler.submit({ diskBytes: 30, resources: ["database"] }, async () => "head");
  const later = scheduler.submit({ diskBytes: 30 }, async () => {
    laterDidStart = true;
    laterStarted.open();
    return "later";
  });
  assert.equal(laterDidStart, false);
  held.open();
  await first;
  assert.equal(await head, "head");
  assert.equal(await later, "later");
  await scheduler.close();
});

test("a rejected writer releases its named-resource lease", async () => {
  const scheduler = createWriterScheduler({ capacity: 1, maxDiskBytes: 100 });
  const nextStarted = gate();
  const failed = scheduler.submit({ diskBytes: 10, resources: ["port:8080"] }, async () => {
    throw new Error("writer failed");
  });
  const next = scheduler.submit({ diskBytes: 10, resources: ["port:8080"] }, async () => {
    nextStarted.open();
    return "released";
  });
  await assert.rejects(failed, /writer failed/);
  await within(nextStarted.opened, "lease released after terminal failure");
  assert.equal(await next, "released");
  await scheduler.close();
});

test("a writer larger than the configured disk budget is refused", async () => {
  const scheduler = createWriterScheduler({ capacity: 1, maxDiskBytes: 10 });
  await assert.rejects(scheduler.submit({ diskBytes: 11 }, async () => undefined), /disk limit/);
  await scheduler.close();
});

test("a writer copy is built from the recorded commit and has no real git metadata", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-copy-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repository = path.join(dir, "repo");
  const storage = path.join(dir, "writers");
  await fs.mkdir(repository);
  await fs.mkdir(storage);
  execFileSync("git", ["init", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.name", "test"]);
  execFileSync("git", ["-C", repository, "config", "user.email", "test@example.invalid"]);
  await fs.writeFile(path.join(repository, "work.txt"), "committed\n");
  await fs.writeFile(path.join(repository, ".gitignore"), "ignored.txt\n");
  execFileSync("git", ["-C", repository, "add", "work.txt", ".gitignore"]);
  execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
  await fs.writeFile(path.join(repository, "ignored.txt"), "parent-only\n");
  const workspace = await createWriterWorkspace(repository, storage);
  assert.equal(await fs.readFile(path.join(workspace.directory, "work.txt"), "utf8"), "committed\n");
  await assert.rejects(fs.lstat(path.join(workspace.directory, "ignored.txt")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(repository, "ignored.txt"), "utf8"), "parent-only\n");
  await assert.rejects(fs.lstat(path.join(workspace.directory, ".git")), { code: "ENOENT" });
  assert.equal(workspace.base, execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
});

test("writer creation refuses a parent with staged, unstaged, untracked, or ignored changes", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-dirty-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repository = path.join(dir, "repo");
  const storage = path.join(dir, "writers");
  await fs.mkdir(repository);
  await fs.mkdir(storage);
  execFileSync("git", ["init", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.name", "test"]);
  execFileSync("git", ["-C", repository, "config", "user.email", "test@example.invalid"]);
  await fs.writeFile(path.join(repository, "tracked.txt"), "committed\n");
  await fs.writeFile(path.join(repository, ".gitignore"), "ignored.txt\n");
  execFileSync("git", ["-C", repository, "add", "tracked.txt", ".gitignore"]);
  execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
  await fs.writeFile(path.join(repository, "tracked.txt"), "unstaged\n");
  await fs.writeFile(path.join(repository, "staged.txt"), "staged\n");
  execFileSync("git", ["-C", repository, "add", "staged.txt"]);
  await fs.writeFile(path.join(repository, "untracked.txt"), "untracked\n");
  await fs.writeFile(path.join(repository, "ignored.txt"), "ignored\n");
  await assert.rejects(createWriterWorkspace(repository, storage), /dirty parent/);
  assert.equal(await fs.readFile(path.join(repository, "tracked.txt"), "utf8"), "unstaged\n");
  assert.equal(await fs.readFile(path.join(repository, "staged.txt"), "utf8"), "staged\n");
  assert.equal(await fs.readFile(path.join(repository, "untracked.txt"), "utf8"), "untracked\n");
  assert.equal(await fs.readFile(path.join(repository, "ignored.txt"), "utf8"), "ignored\n");
});

test("writer creation detects a dirty submodule", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-submodule-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repository = path.join(dir, "repo");
  const submodule = path.join(dir, "submodule");
  const storage = path.join(dir, "writers");
  await fs.mkdir(repository);
  await fs.mkdir(submodule);
  await fs.mkdir(storage);
  for (const pathName of [repository, submodule]) {
    execFileSync("git", ["init", "-b", "main", pathName]);
    execFileSync("git", ["-C", pathName, "config", "user.name", "test"]);
    execFileSync("git", ["-C", pathName, "config", "user.email", "test@example.invalid"]);
  }
  await fs.writeFile(path.join(submodule, "child.txt"), "committed\n");
  execFileSync("git", ["-C", submodule, "add", "child.txt"]);
  execFileSync("git", ["-C", submodule, "commit", "-m", "base"]);
  execFileSync("git", ["-C", repository, "-c", "protocol.file.allow=always", "submodule", "add", submodule, "nested"]);
  execFileSync("git", ["-C", repository, "commit", "-m", "with submodule"]);
  await fs.writeFile(path.join(repository, "nested", "child.txt"), "changed\n");
  await assert.rejects(createWriterWorkspace(repository, storage), /dirty parent/);
  assert.equal(await fs.readFile(path.join(repository, "nested", "child.txt"), "utf8"), "changed\n");
});

test("writer copies refuse symlink paths that expose the real git directory", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-git-link-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "value=base\n");
  await fs.symlink(path.join(repository, ".git"), path.join(repository, "escape"));
  execFileSync("git", ["-C", repository, "add", "escape"]);
  execFileSync("git", ["-C", repository, "commit", "-m", "git link"]);
  await assert.rejects(createWriterWorkspace(repository, storage), /git metadata/);
});

test("writer edits merge serially into a separate branch and each merged result is checked", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-merge-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage, base } = await makeGitRepository(dir, "left=old\nseparator\nright=old\n");
  const first = await createWriterWorkspace(repository, storage);
  const second = await createWriterWorkspace(repository, storage);
  assert.notEqual(first.directory, second.directory);
  await fs.writeFile(path.join(first.directory, "shared.txt"), "left=new\nseparator\nright=old\n");
  await fs.writeFile(path.join(second.directory, "shared.txt"), "left=old\nseparator\nright=new\n");
  const integrator = createWriterIntegrator({
    repository,
    storage,
    resultBranch: "results/ticket-07",
    check: { command: [process.execPath, "-e", "const fs=require('node:fs');const x=fs.readFileSync('shared.txt','utf8');if(!/^left=(old|new)\\nseparator\\nright=(old|new)\\n$/.test(x))process.exit(1)"] },
  });
  const result = await integrator.integrate([first, second]);
  assert.equal(await fs.readFile(path.join(result.directory, "shared.txt"), "utf8"), "left=new\nseparator\nright=new\n");
  assert.equal(execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), base);
  assert.equal(execFileSync("git", ["-C", repository, "rev-parse", "results/ticket-07"], { encoding: "utf8" }).trim(), result.commit);
});

test("a textual conflict keeps both writer copies and refuses to advance the result branch", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-conflict-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage, base } = await makeGitRepository(dir, "value=old\n");
  const first = await createWriterWorkspace(repository, storage);
  const second = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(first.directory, "shared.txt"), "value=first\n");
  await fs.writeFile(path.join(second.directory, "shared.txt"), "value=second\n");
  const integrator = createWriterIntegrator({
    repository,
    storage,
    resultBranch: "results/conflict",
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  await assert.rejects(integrator.integrate([first, second]), /conflict/);
  assert.equal(await fs.readFile(path.join(first.directory, "shared.txt"), "utf8"), "value=first\n");
  assert.equal(await fs.readFile(path.join(second.directory, "shared.txt"), "utf8"), "value=second\n");
  assert.equal(execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), base);
  assert.notEqual(spawnSync("git", ["-C", repository, "rev-parse", "--verify", "refs/heads/results/conflict"]).status, 0);
});

test("a failed post-merge check leaves the result branch at its prior commit", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-check-failure-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage, base } = await makeGitRepository(dir, "value=good\n");
  execFileSync("git", ["-C", repository, "branch", "results/checked", base]);
  const writer = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(writer.directory, "shared.txt"), "value=broken\n");
  const integrator = createWriterIntegrator({
    repository,
    storage,
    resultBranch: "results/checked",
    check: { command: [process.execPath, "-e", "const fs=require('node:fs');if(fs.readFileSync('shared.txt','utf8')!=='value=good\\n')process.exit(1)"] },
  });
  await assert.rejects(integrator.integrate([writer]), /post-merge check failed/);
  assert.equal(execFileSync("git", ["-C", repository, "rev-parse", "refs/heads/results/checked"], { encoding: "utf8" }).trim(), base);
  assert.equal(await fs.readFile(path.join(writer.directory, "shared.txt"), "utf8"), "value=broken\n");
});

test("a slow post-merge check does not block the event loop", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-check-async-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage, base } = await makeGitRepository(dir, "value=old\n");
  execFileSync("git", ["-C", repository, "branch", "results/async", base]);
  const writer = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(writer.directory, "shared.txt"), "value=new\n");
  const integrator = createWriterIntegrator({ repository, storage, resultBranch: "results/async", check: { command: ["sleep", "1.5"] } });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 50);
  try {
    await integrator.integrate([writer]);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 10, `the event loop ticked only ${ticks} times during a 1.5 s check`);
});

test("a post-merge check that times out leaves nothing it started running", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-check-timeout-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage, base } = await makeGitRepository(dir, "value=old\n");
  execFileSync("git", ["-C", repository, "branch", "results/timeout", base]);
  const writer = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(writer.directory, "shared.txt"), "value=new\n");
  const pidFile = path.join(dir, "grandchild.pid");
  const integrator = createWriterIntegrator({
    repository, storage, resultBranch: "results/timeout",
    check: { command: ["/bin/sh", "-c", `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`], timeoutMs: 500 },
  });
  await assert.rejects(integrator.integrate([writer]), /post-merge check/);
  const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
  assert.ok(pid > 0);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((resolve) => setTimeout(resolve, 50)); } catch { alive = false; }
  }
  if (alive) process.kill(pid, "SIGKILL");
  assert.equal(alive, false, "the check's background child outlived the timeout");
});

test("integration refuses untracked parent changes without touching them", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-dirty-integration-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "value=base\n");
  const writer = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(repository, "untracked.txt"), "keep me\n");
  const integrator = createWriterIntegrator({
    repository,
    storage,
    resultBranch: "results/dirty",
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  await assert.rejects(integrator.integrate([writer]), /dirty parent/);
  assert.equal(await fs.readFile(path.join(repository, "untracked.txt"), "utf8"), "keep me\n");
});

test("integration without a configured post-merge check is refused", () => {
  assert.throws(() => createWriterIntegrator({
    repository: "/tmp/repository",
    storage: "/tmp/storage",
    resultBranch: "results/unchecked",
  }), /post-merge check is required/);
});

test("abandoned writer copies are reported and retained", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-abandoned-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "value=base\n");
  const writer = await createWriterWorkspace(repository, storage);
  await fs.writeFile(path.join(writer.directory, "shared.txt"), "value=unmerged\n");
  assert.deepEqual(await listAbandonedWriterCopies(storage), [writer.directory]);
  assert.deepEqual(await listAbandonedWriterCopies(storage, [writer.directory]), []);
  assert.equal(await fs.readFile(path.join(writer.directory, "shared.txt"), "utf8"), "value=unmerged\n");
});

test("the coordinator queues isolated writers and integrates successful work", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-coordinator-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "left=old\nseparator\nright=old\n");
  const supervisor = await createSupervisor({ stateDir: path.join(dir, "state"), agents: {} });
  t.after(() => supervisor.close());
  const coordinator = supervisor.multiAgent({
    repository,
    storage,
    resultBranch: "results/coordinator",
    capacity: 1,
    maxDiskBytes: 1_000_000,
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  const hold = gate();
  const firstStarted = gate();
  const secondStarted = gate();
  const first = coordinator.submit({ diskBytes: 300 }, async (workspace) => {
    await fs.writeFile(path.join(workspace.directory, "shared.txt"), "left=new\nseparator\nright=old\n");
    firstStarted.open();
    await hold.opened;
    return "first";
  });
  await within(firstStarted.opened, "first coordinated writer starts");
  const second = coordinator.submit({ diskBytes: 300 }, async (workspace) => {
    secondStarted.open();
    await fs.writeFile(path.join(workspace.directory, "shared.txt"), "left=old\nseparator\nright=new\n");
    return "second";
  });
  hold.open();
  assert.equal(await first, "first");
  await within(secondStarted.opened, "queued writer starts after the first integration");
  assert.equal(await second, "second");
  const integrated = execFileSync("git", ["-C", repository, "show", "results/coordinator:shared.txt"], { encoding: "utf8" });
  assert.equal(integrated, "left=new\nseparator\nright=new\n");
  assert.deepEqual(await coordinator.listAbandoned(), []);
  await coordinator.close();
});

async function concurrentOneFileEdits(t: TestContext, name: string, contents: readonly [string, string]) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `pi-writer-${name}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "left=old\nseparator\nright=old\n");
  const supervisor = await createSupervisor({ stateDir: path.join(dir, "state"), agents: {} });
  t.after(() => supervisor.close());
  const resultBranch = `results/${name}`;
  const coordinator = supervisor.multiAgent({
    repository,
    storage,
    resultBranch,
    capacity: 2,
    maxDiskBytes: 1_000_000,
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  t.after(() => coordinator.close());
  const bothEdited = gate();
  const directories: string[] = [];
  const edit = (text: string) => coordinator.submit({ diskBytes: 100 }, async (workspace) => {
    await fs.writeFile(path.join(workspace.directory, "shared.txt"), text);
    directories.push(workspace.directory);
    if (directories.length === 2) bothEdited.open();
    await bothEdited.opened;
    return workspace.directory;
  });
  const results = await within(Promise.allSettled([edit(contents[0]), edit(contents[1])]), "both writers edit at the same time and finish");
  const integrated = execFileSync("git", ["-C", repository, "show", `${resultBranch}:shared.txt`], { encoding: "utf8" });
  return { results, integrated, directories, abandoned: await coordinator.listAbandoned() };
}

test("two concurrent runs editing different lines of one file lose no edit", async (t) => {
  const { results, integrated } = await concurrentOneFileEdits(t, "one-file", ["left=new\nseparator\nright=old\n", "left=old\nseparator\nright=new\n"]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "fulfilled"]);
  assert.equal(integrated, "left=new\nseparator\nright=new\n");
});

test("two concurrent runs editing the same line report a conflict and keep the losing copy", async (t) => {
  const { results, integrated, directories, abandoned } = await concurrentOneFileEdits(t, "same-line", ["left=first\nseparator\nright=old\n", "left=second\nseparator\nright=old\n"]);
  const won = results.filter((result) => result.status === "fulfilled");
  const lost = results.filter((result) => result.status === "rejected");
  assert.equal(won.length, 1);
  assert.equal(lost.length, 1);
  const reason: unknown = lost[0]?.status === "rejected" ? lost[0].reason : undefined;
  assert.ok(reason instanceof Error);
  assert.match(reason.message, /textual conflict/);
  const winner = won[0]?.status === "fulfilled" ? won[0].value : "";
  const loser = directories.find((directory) => directory !== winner) ?? "";
  assert.equal(integrated, await fs.readFile(path.join(winner, "shared.txt"), "utf8"));
  assert.deepEqual(abandoned, [loser]);
  assert.notEqual(await fs.readFile(path.join(loser, "shared.txt"), "utf8"), integrated);
  assert.match(await fs.readFile(path.join(loser, "shared.txt"), "utf8"), /^left=(first|second)\n/);
});

test("a supervisor journals writer copies, leases, and checked integration", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-journal-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "value=base\n");
  const stateDir = path.join(dir, "state");
  const supervisor = await createSupervisor({ stateDir, agents: {} });
  t.after(() => supervisor.close());
  const coordinator = supervisor.multiAgent({
    repository,
    storage,
    resultBranch: "results/journal",
    capacity: 1,
    maxDiskBytes: 100_000,
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  await coordinator.submit({ diskBytes: 100, resources: ["database:test"] }, async (workspace) => {
    await fs.writeFile(path.join(workspace.directory, "shared.txt"), "value=checked\n");
  });
  const journalDir = path.join(stateDir, "journal");
  const journal = (await Promise.all((await fs.readdir(journalDir)).map((name) => fs.readFile(path.join(journalDir, name), "utf8")))).join("");
  assert.match(journal, /"type":"writer_queued"/);
  assert.match(journal, /"type":"writer_copy_created"/);
  assert.match(journal, /"type":"writer_lease_acquired"/);
  assert.match(journal, /"type":"writer_integration_checked"/);
  assert.match(journal, /"type":"writer_lease_released"/);
  assert.match(journal, /"type":"writer_ended"/);
  await coordinator.close();
});

test("doctor reports each writer copy as active, integrated or abandoned", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-writer-doctor-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { repository, storage } = await makeGitRepository(dir, "value=base\n");
  const supervisor = await createSupervisor({ stateDir: path.join(dir, "state"), agents: {} });
  t.after(() => supervisor.close());
  const coordinator = supervisor.multiAgent({
    repository,
    storage,
    resultBranch: "results/doctor",
    capacity: 1,
    maxDiskBytes: 100_000,
    check: { command: [process.execPath, "-e", "process.exit(0)"] },
  });
  let integrated = "";
  await coordinator.submit({ diskBytes: 100 }, async (workspace) => {
    integrated = workspace.directory;
    await fs.writeFile(path.join(workspace.directory, "shared.txt"), "value=checked\n");
  });
  let abandoned = "";
  await assert.rejects(coordinator.submit({ diskBytes: 100 }, async (workspace) => {
    abandoned = workspace.directory;
    throw new Error("writer gave up");
  }), /writer gave up/);
  const hold = gate();
  const started = gate();
  let active = "";
  const running = coordinator.submit({ diskBytes: 100 }, async (workspace) => {
    active = workspace.directory;
    started.open();
    await hold.opened;
    throw new Error("released");
  });
  await within(started.opened, "third writer starts");
  try {
    assert.deepEqual(supervisor.doctor().worktrees, [
      { directory: integrated, state: "integrated" },
      { directory: abandoned, state: "abandoned" },
      { directory: active, state: "active" },
    ]);
  } finally {
    hold.open();
  }
  await assert.rejects(running, /released/);
  await coordinator.close();
});

async function makeGitRepository(dir: string, contents: string): Promise<{ repository: string; storage: string; base: string }> {
  const repository = path.join(dir, "repo");
  const storage = path.join(dir, "writers");
  await fs.mkdir(repository);
  await fs.mkdir(storage);
  execFileSync("git", ["init", "-b", "main", repository]);
  execFileSync("git", ["-C", repository, "config", "user.name", "test"]);
  execFileSync("git", ["-C", repository, "config", "user.email", "test@example.invalid"]);
  await fs.writeFile(path.join(repository, "shared.txt"), contents);
  execFileSync("git", ["-C", repository, "add", "shared.txt"]);
  execFileSync("git", ["-C", repository, "commit", "-m", "base"]);
  const base = execFileSync("git", ["-C", repository, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  return { repository, storage, base };
}
