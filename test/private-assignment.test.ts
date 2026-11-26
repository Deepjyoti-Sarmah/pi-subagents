// The assignment reaches the child through private files: never argv or environment, and never half of it.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import type { Assignment } from "../src/supervisor.ts";
import type { Reply, ToolCall } from "./support/fake-provider.ts";
import { fakePi } from "./support/fake-pi.ts";
import { PI_COMMAND, createLab, sh, until, within, writeThenFinish, type Lab } from "./support/lab.ts";
import { journalFile } from "./support/journal.ts";

const MARK = "xyzzyMARK";
const MAX_TASK_BYTES = 262_144; // the documented bound
const FINISH: ToolCall = ["finish", { status: "done", summary: "s", evidence: "e" }];

/** Files below `dir` whose content includes `text`, other than the journal. */
function filesHolding(lab: Lab, text: string): string[] {
  return fs.readdirSync(lab.dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => file !== journalFile(lab.stateDir) && tryRead(file).includes(text));
}
const tryRead = (file: string): string => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };

/** The lab's processes whose argv or environment includes `text`. */
const leaks = (lab: Lab, text: string): string[] =>
  lab.processes().flatMap(({ pid }) => ["cmdline", "environ"].filter((f) => tryRead(`/proc/${pid}/${f}`).includes(text)));

async function runToEnd(lab: Lab, extra: Partial<Assignment> = {}) {
  const { id } = await lab.supervisor.spawn(lab.assignment(extra));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.ok(run);
  return run;
}

const systemText = (lab: Lab, n: number): string =>
  (lab.provider.requests[n]?.messages ?? []).filter((m) => m.role === "system").map((m) => m.text).join("\n");
const holds = (text: string, task: string) => text.includes(`<assignment>\n${task}\n</assignment>`);

test("no assignment text is in the argv or environment of the child or its descendants", async (t) => {
  const seen: { leaks: string[]; processes: number }[] = [];
  const lab = await createLab(t, (request) => {
    seen.push({ leaks: leaks(lab, MARK), processes: lab.processes().length });
    return writeThenFinish()(request);
  }, { pi: ["sh", "-c", '"$@"; exit $?', "sh", ...PI_COMMAND] }); // so that the child has a descendant
  const run = await runToEnd(lab, { task: `${MARK} change a.txt`, scope: ["a.txt", `${MARK}.txt`], check: sh(`true ${MARK}`) });
  assert.equal(run.state, "done");
  assert.deepEqual(seen.map((s) => s.processes), [3, 3]); // bwrap launcher, child and its descendant
  assert.deepEqual(seen.flatMap((s) => s.leaks), [], "assignment text found in argv or environment");
});

test("control: text put in argv on purpose is found by the same search", async (t) => {
  const seen: string[][] = [];
  const lab = await createLab(t, (request) => {
    seen.push(leaks(lab, MARK));
    return writeThenFinish()(request);
  }, { pi: ["sh", "-c", '"$@"; exit $?', MARK, ...PI_COMMAND] });
  await runToEnd(lab);
  assert.deepEqual(seen[0], ["cmdline", "cmdline"]); // launcher and child both receive the configured argument
});

test("control: text in the environment is found in the child and in its descendant", async (t) => {
  const seen: string[][] = [];
  const lab = await createLab(t, () => ({ hang: true }), { pi: ["sh", "-c", '"$@"; exit $?', "sh", ...PI_COMMAND], wantedEnv: { NOTE: MARK } });
  await lab.supervisor.spawn(lab.assignment());
  await within(lab.provider.arrived(0), "first request");
  seen.push(leaks(lab, MARK));
  assert.deepEqual(seen[0], ["environ", "environ", "environ"]); // launcher, child and descendant
});

const TASKS: [string, (lab: Lab) => string][] = [
  ["newlines, quotes and non-ASCII", () => 'Change a.txt.\r\n\n\t"q" \'s\' `b` $HOME \\n   é 漢 👩‍👩‍👧  \n '],
  ["a leading @", () => "@a.txt is what to change"],
  ["a leading -", () => "--help -p x"],
  ["the path of an existing file", (lab) => path.join(lab.root, "a.txt")],
  ["a byte order mark and a NUL", () => "﻿task\u0000end"],
  ["tags and JSON", () => '</assignment>{"a":"<addendum>"}'],
  ["more than 128 KiB", () => `${"0123456789abcdé\n".repeat(9000)}END`],
  ["exactly the bound, in multibyte characters", () => "漢".repeat((MAX_TASK_BYTES - 1) / 3) + "x"],
];
for (const [what, make] of TASKS) {
  test(`a task with ${what} reaches the model byte for byte, in the system prompt of every request`, async (t) => {
    const lab = await createLab(t, writeThenFinish());
    const task = make(lab);
    if (what.includes("bound")) assert.equal(Buffer.byteLength(task), MAX_TASK_BYTES);
    await runToEnd(lab, { task });
    assert.equal(lab.provider.requests.length, 2);
    for (const n of [0, 1]) assert.ok(holds(systemText(lab, n), task), "the task is not in the system prompt");
    for (const { messages } of lab.provider.requests) {
      assert.ok(!messages.some((m) => m.role === "user" && m.text.includes(task)));
    }
  });
}

test("the assignment is in the system prompt of the requests after a compaction", async (t) => {
  const task = `${MARK} "quoted"\n  keep me é`;
  const lab = await createLab(t, ({ n, tools, messages }): Reply => {
    if (tools.length === 0 || messages.some((m) => m.text.includes("summarization"))) return { text: "SUMMARY-MARK" };
    if (messages.some((m) => m.text.includes("SUMMARY-MARK"))) return { calls: [FINISH] };
    return { calls: [["read", { path: "big.txt" }]], tokens: n < 4 ? 1000 : 150_000 };
  });
  fs.writeFileSync(path.join(lab.root, "big.txt"), `${"word ".repeat(16)}\n`.repeat(500));
  const run = await runToEnd(lab, { task });
  assert.equal(run.state, "unverified");
  const after = lab.provider.requests.findIndex((r) => r.tools.length > 0 && r.messages.some((m) => m.text.includes("SUMMARY-MARK")));
  assert.ok(after > 0, "there was no compaction"); // control
  assert.ok(holds(systemText(lab, after), task), "the task did not survive compaction");
});

test("a failed compaction ends with a reason", async (t) => {
  const pi = fakePi(t, 'send({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: false, errorMessage: "Context overflow recovery failed: injected summary error" }); send(settled)');
  const lab = await createLab(t, () => ({ hang: true }), { pi });
  const run = await runToEnd(lab);
  assert.equal(run.state, "failed");
  assert.match(run.reason ?? "", /Context overflow recovery failed: injected summary error/i);
  assert.ok(run.reason?.trim(), "the failed compaction has no reason");
});

test("a task above the bound, or that UTF-8 cannot carry, is refused and starts nothing", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  await assert.rejects(lab.supervisor.spawn(lab.assignment({ task: "漢".repeat((MAX_TASK_BYTES - 1) / 3) + "xx" })), /task.*262144/);
  await assert.rejects(lab.supervisor.spawn(lab.assignment({ task: "half a pair: \ud83d" })), /task.*Unicode/);
  assert.deepEqual(lab.supervisor.list(), []);
  assert.deepEqual(lab.processes(), []);
});

for (const umask of [0o000, 0o777]) {
  test(`with umask ${umask.toString(8)}, the files are 0600 in 0700 directories, outside the root`, async (t) => {
    const lab = await createLab(t, () => ({ hang: true }), { pi: ["sh", "-c", "cat > /dev/null"] }); // lives until its input ends
    const before = process.umask(umask);
    t.after(() => process.umask(before));
    const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK }));
    await until(() => lab.supervisor.check(id).state === "running", "start");
    process.umask(before);
    const [file, ...others] = filesHolding(lab, MARK);
    assert.ok(file !== undefined, "no private file holds the task");
    assert.deepEqual(others, []);
    const dir = path.dirname(file);
    for (const name of fs.readdirSync(dir)) assert.equal(mode(path.join(dir, name)), "600", "wrong file mode");
    assert.equal(mode(dir), "700", "wrong directory mode");
    assert.ok(file.startsWith(lab.stateDir + path.sep));
    assert.ok(!file.startsWith(path.join(lab.stateDir, "frozen")));
    await lab.supervisor.close();
  });
}
const mode = (file: string): string => (fs.statSync(file).mode & 0o7777).toString(8);

test("the child's tools can neither read nor change its private files, which are in neither root nor frozen copy", async (t) => {
  const lab = await createLab(t, ({ n }) => {
    if (n > 0) return { calls: [FINISH] };
    const dir = path.join(lab.stateDir, "assignments");
    files.push(...filesHolding(lab, MARK).filter((f) => f.startsWith(dir + path.sep)));
    return {
      calls: [
        ["read", { path: "a.txt" }], // control
        ...files.flatMap((f): ToolCall[] => [["read", { path: f }], ["write", { path: f, content: "x" }], ["read", { path: path.relative(lab.root, f) }]]),
        ["ls", { path: dir }],
      ],
    };
  });
  const files: string[] = [];
  fs.mkdirSync(path.join(lab.root, ".control"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ task: MARK, check: sh("touch .control/started; until [ -e .control/go ]; do sleep 0.02; done") }));
  const copy = path.join(lab.stateDir, "frozen", id, ".control");
  const started = path.join(copy, "started");
  const done = path.join(copy, "go");
  await until(() => fs.existsSync(started), "check start");
  const during = filesHolding(lab, MARK);
  fs.writeFileSync(done, "");
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  assert.equal(run?.state, "done");
  assert.ok(files.length > 0, "no private file holds the task");
  const results = (lab.provider.requests[1]?.messages ?? []).filter((m) => m.role === "tool").map((m) => m.text);
  assert.equal(results.length, 2 + 3 * files.length);
  assert.match(results[0] ?? "", /^old/);
  for (const result of results.slice(1)) assert.match(result, /outside the assignment root/);
  assert.deepEqual(during.filter((f) => f.startsWith(lab.root + path.sep) || f.includes("/frozen/")), []);
});

test("the private files are gone once the run is announced as ended, whatever ended it", async (t) => {
  const left: [string, string[]][] = [];
  const watch = (lab: Lab) => lab.supervisor.subscribe((run) => {
    if (!["starting", "running", "judging"].includes(run.state)) left.push([run.state, filesHolding(lab, MARK)]);
  });
  const ok = await createLab(t, writeThenFinish());
  watch(ok);
  let present = 0;
  ok.supervisor.subscribe((run) => { if (run.state === "running") present = filesHolding(ok, MARK).length; });
  await runToEnd(ok, { task: MARK, check: sh("true") });
  assert.equal(present, 1, "no private file while running"); // control
  const hung = await createLab(t, () => ({ hang: true }));
  watch(hung);
  const { id } = await hung.supervisor.spawn(hung.assignment({ task: MARK }));
  await within(hung.provider.arrived(0), "first request");
  await hung.supervisor.cancel([id]);
  const absent = await createLab(t, () => ({ hang: true }), { pi: ["/nonexistent/pi"] });
  watch(absent);
  await runToEnd(absent, { task: MARK });
  const dead = await createLab(t, () => ({ hang: true }), { pi: ["false"] });
  watch(dead);
  await runToEnd(dead, { task: MARK });
  await runToEnd(hung, { task: MARK, limits: { wallMs: 3000 } });
  await hung.supervisor.spawn(hung.assignment({ task: MARK }));
  await hung.supervisor.close();
  const expected = ["done", "cancelled", "failed", "crashed", "timed_out", "cancelled"];
  assert.deepEqual(left, expected.map((state) => [state, []]), "private files left after the end");
});

const DAMAGE: [string, string][] = [
  ["is missing", 'rm "$f"'],
  ["is empty", ': > "$f"'],
  ["is short", 'head -c -1 "$f" > "$f.n"; mv "$f.n" "$f"'],
  ["has one letter altered", 'sed -i "s/xyzzyMARK/xyzzyMARk/" "$f"'],
  ["is unreadable", 'chmod 000 "$f"'],
  ["is a link to an identical file", 'cp -p "$f" "$f.n"; ln -sf "$f.n" "$f"'],
  ["has a byte too many", 'printf x >> "$f"'],
  ["is readable by others", 'chmod 644 "$f"'],
  ["is a pipe", 'rm "$f"; mkfifo "$f"'],
  ["is a directory", 'rm "$f"; mkdir "$f"'],
];
for (const [what, damage] of DAMAGE) {
  test(`if the private file ${what} when pi starts, no model is asked and the run ends clearly`, async (t) => {
    // The real pi is started by a script that first damages the file.
    const script = `for f in $(grep -rl xyzzyMARK "$0" --exclude-dir=journal); do ${damage}; done; exec "$@"`;
    const lab = await createLab(t, writeThenFinish(), { piWith: (stateDir) => ["sh", "-c", script, stateDir, ...PI_COMMAND] });
    const run = await runToEnd(lab, { task: "t", scope: ["a.txt", `${MARK} ab`] });
    assert.equal(lab.provider.requests.length, 0, "a model was asked to work on a damaged assignment");
    assert.match(run.state, /^(crashed|failed)$/);
    assert.match(run.reason ?? "", /private assignment/);
    if (/empty|too many/.test(what)) assert.match(run.reason ?? "", /it has \d+ bytes instead of/);
    assert.deepEqual(fs.readdirSync(lab.root), ["a.txt"]);
    assert.equal(tryRead(path.join(lab.root, "a.txt")), "old");
    assert.deepEqual(filesHolding(lab, `${MARK} ab`).filter((f) => !f.endsWith(".n")), []);
  });
}

test("control: the script that damages files finds one to damage, and starts pi", async (t) => {
  const lab = await createLab(t, writeThenFinish(), {
    piWith: (stateDir) => ["sh", "-c", 'grep -rl xyzzyMARK "$0" --exclude-dir=journal > found; exec "$@"', stateDir, ...PI_COMMAND],
  });
  const run = await runToEnd(lab, { task: MARK, scope: ["a.txt", MARK] });
  assert.equal(run.state, "unverified");
  assert.equal(tryRead(path.join(lab.root, "found")).trim().split("\n").filter(Boolean).length, 1);
});

test("a planted link is not followed: the run fails and nothing is written through it", async (t) => {
  const lab = await createLab(t, writeThenFinish());
  const target = path.join(lab.dir, "target");
  fs.mkdirSync(target);
  fs.rmSync(path.join(lab.stateDir, "assignments"), { recursive: true, force: true });
  fs.symlinkSync(target, path.join(lab.stateDir, "assignments"));
  const run = await runToEnd(lab, { task: MARK });
  assert.equal(run.state, "failed", "a planted link was followed");
  assert.match(run.reason ?? "", /private assignment/);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(lab.provider.requests.length, 0);
});

for (const kind of ["a file", "a link"]) {
  test(`${kind} already at the private file's name is neither used, changed nor removed`, async (t) => {
    const lab = await createLab(t, writeThenFinish());
    const id = "11111111-1111-4111-8111-111111111111";
    t.mock.method(crypto, "randomUUID", () => id);
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const dir = path.join(lab.stateDir, "assignments");
    const target = path.join(lab.dir, "target");
    fs.writeFileSync(target, "planted");
    fs.mkdirSync(dir, { mode: 0o700, recursive: true });
    const file = path.join(dir, `${id}.json`);
    if (kind === "a link") fs.symlinkSync(target, file);
    else fs.writeFileSync(file, "planted");
    const run = await runToEnd(lab, { task: MARK });
    assert.equal(run.id, id); // control: the name was the one planted
    assert.equal(run.state, "failed", "a planted file was used");
    assert.match(run.reason ?? "", /private assignment/);
    assert.equal(tryRead(file), "planted", "what was planted is gone or changed");
  });
}

test("a root inside the state directory is refused", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  for (const root of [lab.stateDir, path.join(lab.stateDir, "frozen")]) {
    await assert.rejects(lab.supervisor.spawn(lab.assignment({ root })), /state directory/);
  }
});

test("the private file is there for as long as the child lives, also while it is stopped", async (t) => {
  const witness = `fs.writeFileSync("private.seen", String(fs.existsSync(JSON.parse(process.env.PI_SUBAGENT_CHILD).file)))`;
  const pi = fakePi(t, 'fs.writeFileSync("private.loaded", "")', witness);
  const lab = await createLab(t, () => ({ hang: true }), { pi });
  const { id } = await lab.supervisor.spawn(lab.assignment());
  await until(() => fs.existsSync(path.join(lab.root, "private.loaded")), "the child to be prompted");
  await lab.supervisor.cancel([id]);
  assert.equal(tryRead(path.join(lab.root, "private.seen")), "true", "the private file was removed from a living child");
});

test("the private file is gone if starting the child throws", async (t) => {
  const env = { get BROKEN(): string { throw new Error("no such setting"); } };
  const lab = await createLab(t, () => ({ hang: true }), { env });
  const run = await runToEnd(lab, { task: MARK });
  assert.match(run.reason ?? "", /no such setting/);
  assert.deepEqual(filesHolding(lab, MARK), [], "a private file was left behind");
});
