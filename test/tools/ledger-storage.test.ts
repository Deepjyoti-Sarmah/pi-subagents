import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { LEDGER, assertPasses, assertRefused, commit, createRepository, ledgerFile, record, runLedger } from "../support/ledger.ts";
import { waitUntil } from "../support/wait.ts";

test("no subcommand accepts a typed-in entry", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "echo real"));
  const before = fs.readFileSync(ledgerFile(repo), "utf8");
  const outputHash = createHash("sha256").update("real\n").digest("hex");
  const typed = { version: 2, time: "t", actor: "a", ticket: "01", kind: "red", label: "c1", expect: "boom", command: ["never-run"], exitCode: 1, outputHash, commit: "c", tree: "t", cwd: "", testFilesHash: outputHash, verdict: null };
  for (const draft of [typed, { ...typed, version: undefined, cwd: undefined, testFilesHash: undefined, verdict: undefined }]) {
    for (const command of ["append-under-lock", "append", "import", "run"]) {
      const result = spawnSync(process.execPath, [LEDGER, command], { cwd: repo, input: JSON.stringify(draft), encoding: "utf8" });
      assertRefused({ status: result.status, output: result.stdout + result.stderr });
    }
  }
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8"), before);
});

test("a long command does not hold up another run", async (t) => {
  const repo = createRepository(t);
  const long = spawn(process.execPath, [LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "long", "--", "sh", "-c", "echo started; touch .git/started; until test -f .git/go; do sleep 0.05; done"], { cwd: repo, stdio: "ignore" });
  const ended = once(long, "exit");
  try {
    await waitUntil(() => fs.existsSync(path.join(repo, ".git/started")));
    const other = spawnSync(process.execPath, [LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "short", "--", "true"], { cwd: repo, encoding: "utf8", timeout: 20_000 });
    assert.equal(other.status, 0, other.stderr);
  } finally {
    fs.writeFileSync(path.join(repo, ".git/go"), "");
  }
  assert.deepEqual((await ended)[0], 0);
  assertPasses(runLedger(repo, "verify"));
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8").trimEnd().split("\n").length, 2);
});

test("an append waits for whoever holds the kernel lock", async (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const holder = spawn("flock", [path.join(repo, ".git/evidence/lock"), "sh", "-c", "echo held; read line"], { stdio: ["pipe", "pipe", "ignore"] });
  await once(holder.stdout, "data");
  const writer = spawn(process.execPath, [LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c2", "--", "true"], { cwd: repo, stdio: "ignore" });
  const ended = once(writer, "exit");
  const signal = AbortSignal.timeout(3000);
  const early = await Promise.race([ended, once(signal, "abort").then(() => "waiting")]);
  holder.stdin.end();
  assert.equal(early, "waiting");
  assert.deepEqual((await ended)[0], 0);
  assertPasses(runLedger(repo, "verify"));
});

test("a failed output write leaves stored evidence and the ledger intact", (t) => {
  const repo = createRepository(t);
  const shell = "yes | head -c 200000";
  assertPasses(record(repo, "green", shell));
  const before = fs.readFileSync(ledgerFile(repo), "utf8");
  const runLimited = (body: string) => spawnSync("bash", ["-c", 'ulimit -f 64; exec "$@"', "bash", process.execPath, LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "sh", "-c", body], { cwd: repo, encoding: "utf8" });
  runLimited(shell);
  assert.notEqual(runLimited("yes no | head -c 200000").status, 0, "control: the limit does stop the write");
  assertPasses(runLedger(repo, "verify"));
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8").startsWith(before), true);
  assert.deepEqual(fs.readdirSync(path.join(repo, ".git/evidence/outputs")).filter((name) => !/^[0-9a-f]{64}$/.test(name)), []);
  assertPasses(record(repo, "green", shell));
});

test("a failed ledger append is rolled back", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", `: ${"x".repeat(1500)}`));
  const before = fs.readFileSync(ledgerFile(repo), "utf8");
  const blocks = Math.floor(before.length / 1024) + 1;
  const limited = spawnSync("bash", ["-c", `ulimit -f ${blocks}; exec "$@"`, "bash", process.execPath, LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "sh", "-c", `: ${"x".repeat(1500)}`], { cwd: repo, encoding: "utf8" });
  assert.notEqual(limited.status, 0, "control: the limit does stop the append");
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8"), before);
  assertPasses(runLedger(repo, "verify"));
});

test("every recorded field is protected by the hash", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "echo one"));
  assertPasses(record(repo, "green", "echo two"));
  const original = fs.readFileSync(ledgerFile(repo), "utf8");
  const [first = "", second = ""] = original.trimEnd().split("\n");
  const entry: unknown = JSON.parse(second);
  assert.ok(typeof entry === "object" && entry !== null);
  const other: unknown = JSON.parse(first);
  assert.ok(typeof other === "object" && other !== null && "outputHash" in other);
  const replacements: Record<string, unknown> = { version: 1, time: "later", actor: "a2", ticket: "02", kind: "red", label: "c2", expect: "x", command: ["sh"], exitCode: 7, outputHash: other.outputHash, commit: "c", tree: "t", cwd: "sub", testFilesHash: other.outputHash, verdict: "approve" };
  assert.deepEqual(Object.keys(entry).sort(), [...Object.keys(replacements), "hash", "previousHash"].sort());
  for (const [field, value] of Object.entries(replacements)) {
    fs.writeFileSync(ledgerFile(repo), `${first}\n${JSON.stringify({ ...entry, [field]: value })}\n`);
    assertRefused(runLedger(repo, "verify"));
  }
  fs.writeFileSync(ledgerFile(repo), original);
  assertPasses(runLedger(repo, "verify"));
});

test("a missing stored output is detected", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "echo evidence"));
  fs.rmSync(path.join(repo, ".git/evidence/outputs", createHash("sha256").update("evidence\n").digest("hex")));
  assertRefused(runLedger(repo, "verify"));
});

test("every worktree shares one ledger", (t) => {
  const repo = createRepository(t);
  const second = path.join(repo, ".git/second");
  assert.equal(spawnSync("git", ["worktree", "add", "-q", "-b", "other", second], { cwd: repo }).status, 0);
  assertPasses(record(second, "green", "true"));
  assert.match(runLedger(repo, "verify").output, /ledger ok: 1 entries/);
});

test("removing the first entry is detected", (t) => {
  const repo = createRepository(t);
  for (const shell of ["echo 1", "echo 2"]) assertPasses(record(repo, "green", shell));
  const [, second = ""] = fs.readFileSync(ledgerFile(repo), "utf8").split("\n");
  fs.writeFileSync(ledgerFile(repo), `${second}\n`);
  const result = runLedger(repo, "verify");
  assertRefused(result);
  assert.match(result.output, /entry 1 does not follow the entry before it/);
});

test("a saved head must match in full", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const head = runLedger(repo, "head").output.trim();
  assertPasses(runLedger(repo, "verify", "--contains", head));
  for (const part of ["", head.slice(0, 8), head.slice(0, -1), head.slice(1)]) assertRefused(runLedger(repo, "verify", "--contains", part));
});

test("nothing is appended to a ledger that broke while the command ran, and no command runs on one that is broken", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const broken = `${fs.readFileSync(ledgerFile(repo), "utf8")}{}\n`;
  const during = record(repo, "green", "echo '{}' >> .git/evidence/ledger.jsonl");
  assertRefused(during);
  assert.match(during.output, /ledger is broken: entry 2 is malformed/);
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8"), broken);
  assertRefused(record(repo, "green", "touch .git/ran"));
  assert.equal(fs.existsSync(path.join(repo, ".git/ran")), false);
  assert.equal(fs.readFileSync(ledgerFile(repo), "utf8"), broken);
});

test("a lock that cannot be taken is refused, for reading and for writing", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const before = fs.readFileSync(ledgerFile(repo), "utf8");
  fs.mkdirSync(path.join(repo, ".git/bin"));
  fs.writeFileSync(path.join(repo, ".git/bin/flock"), `#!/bin/sh\ntest "$1" = "$UNLOCKABLE" && { echo no lock >&2; exit 1; }\nexit 0\n`, { mode: 0o755 });
  const run = (mode: string) => {
    const result = spawnSync(process.execPath, [LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "true"], { cwd: repo, encoding: "utf8", env: { ...process.env, UNLOCKABLE: mode, PATH: `${path.join(repo, ".git/bin")}:${process.env.PATH}` } });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  for (const mode of ["-s", "-x"]) {
    const refused = run(mode);
    assertRefused(refused);
    assert.match(refused.output, /the ledger could not be locked: no lock/);
    assert.equal(fs.readFileSync(ledgerFile(repo), "utf8"), before);
  }
  assertPasses(run("none"));
});

test("an entry that was only partly written is detected", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const whole = fs.readFileSync(ledgerFile(repo), "utf8");
  for (const text of [`${whole}{"version"`, whole.slice(0, -1), `${whole} `]) {
    fs.writeFileSync(ledgerFile(repo), text);
    const result = runLedger(repo, "verify");
    assertRefused(result);
    assert.match(result.output, /the last entry is incomplete/);
  }
});

test("output is never written through a link that already has the temporary name", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const victim = path.join(repo, ".git/victim");
  fs.writeFileSync(victim, "untouched");
  const hash = createHash("sha256").update("planted\n").digest("hex");
  const plant = `ln -s "$PWD/.git/victim" .git/evidence/outputs/.${hash}.$$; exec "$@"`; // the process keeps its number
  const result = spawnSync("sh", ["-c", plant, "sh", process.execPath, LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "echo", "planted"], { cwd: repo, encoding: "utf8" });
  assertRefused({ status: result.status, output: result.stdout + result.stderr });
  assert.equal(fs.readFileSync(victim, "utf8"), "untouched");
  assertPasses(runLedger(repo, "verify"));
});

test("an entry and the directories that name it are on disk before it is reported", (t) => {
  const repo = createRepository(t);
  const preload = path.join(repo, ".git/preload.mjs");
  fs.writeFileSync(preload, 'import fs from "node:fs";\nconst sync = fs.fsyncSync;\nfs.fsyncSync = (file) => { sync(file); fs.appendFileSync(process.env.SYNCED, `${fs.readlinkSync(`/proc/self/fd/${file}`)}\\n`); };\n');
  const synced = path.join(repo, ".git/synced");
  const result = spawnSync(process.execPath, ["--import", preload, LEDGER, "run", "--actor", "a1", "--ticket", "01", "--kind", "green", "--label", "c1", "--", "true"], { cwd: repo, encoding: "utf8", env: { ...process.env, SYNCED: synced } });
  assertPasses({ status: result.status, output: result.stdout + result.stderr });
  const names = fs.readFileSync(synced, "utf8").trimEnd().split("\n").map((name) => path.relative(fs.realpathSync(repo), name).replace(/\.[0-9a-f]{64}\.\d+$/, "temporary"));
  const output = [".git/evidence/outputs/temporary", ".git/evidence/outputs"];
  assert.deepEqual(names, [...output, ...output, ".git/evidence/ledger.jsonl", ".git/evidence"]);
});

test("a ledger that can only be read is verified", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  fs.chmodSync(path.join(path.dirname(ledgerFile(repo)), "lock"), 0o400);
  assertPasses(runLedger(repo, "verify"));
});

test("an empty ledger file holds no entries", (t) => {
  const repo = createRepository(t);
  fs.mkdirSync(path.dirname(ledgerFile(repo)));
  fs.writeFileSync(ledgerFile(repo), "");
  assert.match(runLedger(repo, "verify").output, /^ledger ok: 0 entries/);
});

test("output that is already stored is not written again", (t) => {
  const repo = createRepository(t);
  const outputs = path.join(path.dirname(ledgerFile(repo)), "outputs");
  const listFiles = () => fs.readdirSync(outputs).sort().map((name) => [name, fs.statSync(path.join(outputs, name)).ino]);
  assertPasses(record(repo, "green", "echo same"));
  const before = listFiles();
  assertPasses(record(repo, "green", "echo same"));
  assert.deepEqual(listFiles(), before);
});
