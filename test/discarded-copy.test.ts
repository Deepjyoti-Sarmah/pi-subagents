// What removing a copy removes, and what it must leave as it was, whatever a check has put into the copy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test from "node:test";
import { git, repository } from "./support/freezing.ts";
import { createLab, sh, within, writeThenFinish, type Lab } from "./support/lab.ts";
import { runInNamespace } from "./support/namespace.ts";
import type { RunSnapshot } from "../src/supervisor.ts";

async function judged(lab: Lab, check: string): Promise<RunSnapshot> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh(check) }));
  const [run] = await within(lab.supervisor.wait([id]), "wait");
  if (!run) throw new Error("no run");
  return run;
}

const frozenLeft = (lab: Lab): string[] => fs.readdirSync(path.join(lab.stateDir, "frozen"));

/** Modes and contents of everything in `directory`. */
const state = (directory: string): string =>
  execFileSync("sh", ["-c", "find . -printf '%p %y %m\\n' | sort; find . -type f | sort | xargs cksum"], { cwd: directory, encoding: "utf8" });

/** Not to be removed before the directory is opened up. */
const SHUT = "mkdir shut && mv dep shut && chmod 0 shut";

const HARD_LINKS: [string, (outside: string, lab: Lab) => string][] = [
  ["a file of the live root", (_, lab) => `ln -f ${lab.root}/a.txt dep && test $(stat -c %h dep) = 2`],
  ["a file outside the root", (outside) => `ln ${outside}/blob dep && test $(stat -c %h dep) = 2`],
  ["the objects of another repository, by a local clone", (outside) => `git clone -q ${outside}/other dep && find dep/.git/objects -links 2 -type f | grep -q .`],
];
for (const [what, link] of HARD_LINKS) {
  test(`discarding a copy into which a check hard-linked ${what} changes no mode there`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    const outside = path.join(lab.dir, "outside");
    repository(path.join(outside, "other"));
    fs.writeFileSync(path.join(outside, "blob"), "b", { mode: 0o444 });
    fs.writeFileSync(path.join(lab.root, "mine"), "m", { mode: 0o444 });
    const before = state(outside);
    const modes = (): string => execFileSync("stat", ["-c", "%n %a", ".", "a.txt", "mine"], { cwd: lab.root, encoding: "utf8" });
    const rootBefore = modes();
    const run = await judged(lab, `${link(outside, lab)} && ${SHUT}`); // the link is the control: it was made
    assert.equal(state(outside), before, "discarding a copy changed what is outside");
    assert.equal(modes(), rootBefore, "discarding a copy changed the live root");
    assert.equal(run.state, "done", `${run.reason} ${run.check?.output}`);
    assert.deepEqual(frozenLeft(lab), [], "a copy was left behind");
  });
}

test("a copy with nested directories that cannot be read, or not be written, is removed", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const rootDir = path.join(lab.root, "fixed/inner");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(path.join(rootDir, "f"), "x", { mode: 0o400 });
  fs.chmodSync(rootDir, 0o555);
  fs.chmodSync(path.dirname(rootDir), 0o555);
  const run = await judged(lab, `set -e
    mkdir -p a/b/c r/s; touch a/b/c/f a/b/g r/f r/s/f "$(printf 'r/\\377')"; mkdir "$(printf 'r/d\\377')"
    ln -s / r/link; mkfifo r/pipe
    chmod 0 a/b/c; chmod 0 a/b; chmod 0 a; chmod 555 r/s; chmod 555 r; chmod 0 .`);
  const left = frozenLeft(lab);
  fs.chmodSync(path.dirname(rootDir), 0o755);
  fs.chmodSync(rootDir, 0o755);
  assert.equal(run.state, "done", `${run.reason} ${run.check?.output}`);
  assert.deepEqual(left, [], "a copy was left behind");
});

/** What takes a directory's place. */
const LINK = (outside: string, place: string): void => fs.symlinkSync(outside, place);
const HARD_LINK = (outside: string, place: string): void => fs.linkSync(path.join(outside, "f"), place);
// A directory that must be opened up first is reached by more of the walk than one that is writable.
const SWAPS: [string, number, "before" | "after", typeof LINK][] = [
  ["a directory is replaced by a link just before it is opened", 0o755, "before", LINK],
  ["a directory is replaced by a link just after it is opened", 0o755, "after", LINK],
  ["a read-only directory is replaced by a link just before it is opened", 0o555, "before", LINK],
  ["a read-only directory is replaced by a link just after it is opened", 0o555, "after", LINK],
  ["a directory is replaced by a hard link just before it is opened", 0o755, "before", HARD_LINK],
];
for (const [what, mode, moment, replacement] of SWAPS) {
  test(`discarding a copy in which ${what} changes nothing at its other end`, async (t) => {
    const lab = await createLab(t, writeThenFinish("good"));
    const outside = path.join(lab.dir, "outside");
    fs.mkdirSync(outside);
    fs.chmodSync(outside, 0o755); // whatever the umask: not the mode that a directory is opened up to
    fs.writeFileSync(path.join(outside, "f"), "outside", { mode: 0o400 });
    const swapped = path.join(lab.root, "swapped");
    fs.mkdirSync(swapped);
    fs.writeFileSync(path.join(swapped, "f"), "copied");
    fs.chmodSync(swapped, mode);
    const { open } = fs.promises;
    let swaps = 0;
    const swap = (name: string): void => {
      const real = path.join(fs.realpathSync(path.dirname(name)), path.basename(name));
      assert.equal(fs.statSync(real).mode & 0o777, mode, "control: the copy has the directory's mode");
      fs.renameSync(real, `${real}-moved`);
      replacement(outside, real);
      swaps++;
    };
    t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
      const name = String(args[0]);
      const wanted = path.basename(name) === "swapped";
      if (wanted && moment === "before") swap(name);
      const handle = await open(...args);
      if (wanted && moment === "after") swap(name);
      return handle;
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    try {
      const before = state(outside);
      const run = await judged(lab, "true");
      assert.equal(swaps, 1, "control: the directory was replaced");
      assert.equal(state(outside), before, `discarding a copy changed what is outside: ${what}`);
      assert.equal(run.state, "done", run.reason);
    } finally {
      execFileSync("chmod", ["-R", "u+rwx", lab.dir]); // or the lab cannot be removed
    }
  });
}

/** Directories of copies that this process has open. */
function openCopies(lab: Lab): string[] {
  const target = (fd: string): string => {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { return ""; } // the one that lists them is closed by now
  };
  return fs.readdirSync("/proc/self/fd").map(target).filter((name) => name.startsWith(path.join(lab.stateDir, "frozen")));
}

test("a copy is discarded without leaving a directory of it open", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  fs.mkdirSync(path.join(lab.root, "a/b"), { recursive: true });
  const { unlink } = fs.promises;
  let most = 0;
  t.mock.method(fs.promises, "unlink", async (...args: Parameters<typeof unlink>) => {
    most = Math.max(most, openCopies(lab).length);
    return unlink(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const run = await judged(lab, "true");
  assert.ok(most >= 2, `control: directories were seen open: ${most}`);
  assert.deepEqual(openCopies(lab), [], "a directory of a discarded copy was left open");
  assert.equal(run.state, "done", run.reason);
});

test("discarding a copy stops at the first entry that cannot be removed, and leaves no directory of it open", async (t) => {
  const lab = await createLab(t, writeThenFinish("good"));
  const { unlink } = fs.promises;
  const names = ["1", "2", "3", "4", "5"];
  let failures = 0;
  let seenOpen = 0;
  t.mock.method(fs.promises, "unlink", async (...args: Parameters<typeof unlink>) => {
    const name = String(args[0]);
    if (failures > 0 || !names.includes(path.basename(name))) return unlink(...args);
    failures++;
    seenOpen = openCopies(lab).length;
    throw Object.assign(new Error("EBUSY: made to fail"), { code: "EBUSY" });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const run = await judged(lab, "mkdir d && cd d && touch 1 2 3 4 5");
  assert.equal(failures, 1, "control: an entry could not be removed");
  assert.ok(seenOpen >= 1, "control: a directory was seen open");
  const [left = ""] = frozenLeft(lab);
  assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "frozen", left, "d")).sort(), names, "discarding went on after it failed");
  assert.deepEqual(openCopies(lab), [], "a directory of a copy that could not be discarded was left open");
  assert.equal(run.state, "done", run.reason);
});

const BELOW = 'mkdir m && mount --bind "$1" m && test -f m/d/f';
const OVER = 'mount --bind "$1" "$PWD" && test -f "$PWD/d/f"';
const SAME = "mkdir -m 700 outside/d && echo x > outside/d/f && chmod 400 outside/d/f && chmod 500 outside/d";
/** What is mounted, how it is made, the check that mounts it, and what its state must show to begin with. */
const MOUNTS: [string, string, string, RegExp][] = [
  ["a directory of another filesystem", "mount -t tmpfs none outside && mkdir -m 500 outside/d && echo x > outside/d/f && chmod 400 outside/d/f", BELOW, /d\/f f 400/],
  ["a directory of the same filesystem", SAME, BELOW, /d\/f f 400/],
  ["a directory over the copy itself", SAME, OVER, /d\/f f 400/],
  ["a read-only directory", `${SAME} && chmod 555 outside`, BELOW, /^\. d 555$/m],
];
for (const [what, make, check, unchanged] of MOUNTS) {
  test(`discarding a copy into which a check mounted ${what} changes nothing there`, (t) => {
    const found = runInNamespace(t, make, `
      const before = state();
      const { id } = await supervisor.spawn({ agent: "a", task: "t", root, check: { command: ["sh", "-c", ${JSON.stringify(check)}, "sh", outside] } });
      release();
      const [run] = await supervisor.wait([id]);
      report({ verdict: run.state, output: run.check?.output, before, after: state(), mounts: fs.readFileSync("/proc/self/mountinfo", "utf8") });
    `);
    assert.equal(found.verdict, "done", `control: it was mounted: ${JSON.stringify(found)}`);
    assert.match(found.before ?? "", /d\/f f 400/, "control: there was something to change");
    assert.match(found.before ?? "", unchanged, "control: the state tells what must not change");
    assert.match(found.mounts ?? "", /\/state\/frozen\/\S+ /, "control: it was mounted in the copy while that was discarded");
    assert.equal(found.after, found.before, `discarding a copy changed what was mounted in it: ${what}`);
  });
}

test("a root over which another filesystem was mounted, whose root has the same inode, is never done", (t) => {
  const found = runInNamespace(t, "mount -t tmpfs none root && echo good > root/a.txt", `
    const { id } = await supervisor.spawn({ agent: "a", task: "t", root, check: { command: ["true"] } });
    const before = fs.statSync(root);
    execFileSync("sh", ["-c", "mount -t tmpfs none root && echo good > root/a.txt"]);
    const after = fs.statSync(root);
    release();
    const [run] = await supervisor.wait([id]);
    report({ verdict: run.state, reason: run.reason, control: before.ino === after.ino && before.dev !== after.dev ? "only dev differs" : "no" });
  `);
  assert.equal(found.control, "only dev differs", "control: the two have one inode number");
  assert.equal(found.verdict, "unverified", "a replaced root was called done");
  assert.match(found.reason ?? "", /the root is not the directory that was accepted/);
});
