// A root that is replaced while a run goes on: the run is about the directory that was accepted, and no other.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fakePi } from "./support/fake-pi.ts";
import { git, openedHere, replaceCp, replaceProgram, repository } from "./support/freezing.ts";
import { createLab, read, sh, until, within, type Lab } from "./support/lab.ts";
import type { RunSnapshot } from "../src/supervisor.ts";

const REPLACED = /the root is not the directory that was accepted/;

/** What replaces the root "$1", by name. The directory that was accepted lives on beside it, or beside its parent. */
const REPLACEMENTS: [string, string, (root: string) => string][] = [
  ["a link to itself", 'mv "$1" "$1-moved" && ln -s "$1-moved" "$1"', (root) => `${root}-moved`],
  ["an identical directory", 'mv "$1" "$1-moved" && /usr/bin/cp -a "$1-moved" "$1"', (root) => `${root}-moved`],
  [
    "itself, below a link in place of its parent",
    'p="${1%/*}"; mv "$p" "$p-moved" && ln -s "$p-moved" "$p"',
    (root) => path.join(`${path.dirname(root)}-moved`, path.basename(root)),
  ],
];

interface World {
  lab: Lab;
  root: string;
  /** Replaces the root, as a shell command. */
  swap: string;
  /** Lets the child, which waits for this, claim that it is done. */
  release(): void;
}

/** `cp` replaces the program of that name; in it, as in what `swap` is made of, the root is "$5". */
async function world(t: TestContext, replacement: string, cp?: (swap: string) => string): Promise<World> {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-replaced-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const script = path.join(outer, "swap.sh");
  fs.writeFileSync(script, replacement);
  if (cp) replaceCp(t, outer, cp(`sh ${script} "$5"`));
  const pi = fakePi(t, `const timer = setInterval(() => {
    if (!fs.existsSync(process.argv[1] + ".go")) return;
    clearInterval(timer);
    send(finish(claim)); send(stopped); send(settled);
  }, 10)`);
  const lab = await createLab(t, () => ({ hang: true }), { pi });
  const root = path.join(lab.dir, "parent/root");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "a.txt"), "good");
  return { lab, root, swap: `sh ${script} ${root}`, release: () => fs.writeFileSync(`${pi[1]}.go`, "") };
}

const run = async (lab: Lab, id: RunSnapshot["id"]): Promise<RunSnapshot> => {
  const [found] = await within(lab.supervisor.wait([id]), "wait");
  if (!found) throw new Error("no run");
  return found;
};

/** Everything in `directory`, with the contents of what may tell. */
const state = (directory: string): string =>
  execFileSync("sh", ["-c", "find . ! -name index -printf '%p %y %m %l\\n' | sort; cat a.txt; test ! -f .git || cat .git"], { cwd: directory, encoding: "utf8" });

const TAMPER = "echo tampered > a.txt";

const MOMENTS: [string, (swap: string) => { cp?: string; check?: string; early?: true; duringCheck?: true }][] = [
  ["while the child works", () => ({ early: true })],
  ["just before it is copied", (swap) => ({ cp: `${swap}; exec /usr/bin/cp "$@"` })],
  ["just after it was copied", (swap) => ({ cp: `/usr/bin/cp "$@"; ${swap}` })],
  ["while the check runs", () => ({ duringCheck: true })],
];
for (const [replacement, script, moved] of REPLACEMENTS) {
  for (const [moment, plan] of MOMENTS) {
    test(`a root that is replaced by ${replacement} ${moment} is never done, and nothing live is touched`, async (t) => {
      const wanted = plan("");
      const { lab, root, swap, release } = await world(t, script, wanted.cp ? (inCp) => plan(inCp).cp ?? "" : undefined);
      if (wanted.duringCheck) fs.mkdirSync(path.join(root, ".control"));
      const check = sh(wanted.duringCheck
        ? "touch .control/started; until [ -e .control/go ]; do sleep 0.02; done; echo tampered > a.txt"
        : `${TAMPER}${plan(swap).check === undefined ? "" : `; ${swap}`}`);
      const { id } = await lab.supervisor.spawn(lab.assignment({ root, check }));
      const before = state(root);
      if (wanted.early) execFileSync("sh", ["-c", swap]);
      release();
      if (wanted.duringCheck) {
        const frozen = path.join(lab.stateDir, "frozen", id);
        await until(() => fs.existsSync(path.join(frozen, ".control", "started")), "check start");
        execFileSync("sh", ["-c", swap]);
        fs.writeFileSync(path.join(frozen, ".control", "go"), "");
      }
      const { state: verdict, reason } = await run(lab, id);
      assert.equal(state(moved(root)), before, "judging changed the live root");
      assert.equal(verdict, "unverified", "a replaced root was called done");
      assert.match(reason ?? "", REPLACED);
      assert.deepEqual(fs.readdirSync(path.join(lab.stateDir, "frozen")), [], "a copy was left behind");
    });
  }
}

const REPOSITORIES: [string, (lab: Lab, root: string) => void][] = [
  ["a main worktree that has linked ones", (lab, root) => git(repository(root), "worktree", "add", "-q", path.join(lab.dir, "linked"))],
  ["a linked worktree", (lab, root) => {
    fs.rmSync(root, { recursive: true });
    git(repository(path.join(lab.dir, "main")), "worktree", "add", "-q", root);
    fs.writeFileSync(path.join(root, "a.txt"), "good");
  }],
];
for (const [what, make] of REPOSITORIES) {
  test(`${what} that is replaced by a link to itself keeps its git metadata`, async (t) => {
    const [, script = "", moved] = REPLACEMENTS[0] ?? [];
    const { lab, root, swap, release } = await world(t, script);
    make(lab, root);
    const { id } = await lab.supervisor.spawn(lab.assignment({ root, check: sh(TAMPER) }));
    const before = state(root);
    execFileSync("sh", ["-c", swap]);
    release();
    const { state: verdict } = await run(lab, id);
    assert.equal(state(moved?.(root) ?? ""), before, "judging changed the live root");
    assert.equal(verdict, "unverified");
  });
}

test("a root that is replaced by a link to itself while it is compared is never done", async (t) => {
  const [, script = ""] = REPLACEMENTS[0] ?? [];
  const { lab, root, swap, release } = await world(t, script);
  const huge = path.join(root, "huge");
  fs.writeFileSync(huge, "");
  fs.truncateSync(huge, 2 ** 30); // sparse; takes a while to read
  const { id } = await lab.supervisor.spawn(lab.assignment({ root, check: sh("true", 60_000) }));
  release();
  await until(() => openedHere().includes(huge), "the reading of the live root");
  execFileSync("sh", ["-c", swap]);
  const { state: verdict, reason } = await run(lab, id);
  assert.equal(verdict, "unverified", "a replaced root was called done");
  assert.match(reason ?? "", REPLACED);
});

test("a copy that is a link, and cannot be removed, is not made writable at its other end", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-replaced-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, 'ln -s "$5" "$6"; chmod 500 "${6%/*}"');
  const { lab, root, release } = await world(t, "");
  fs.chmodSync(path.join(root, "a.txt"), 0o400);
  fs.chmodSync(root, 0o500);
  const before = state(root);
  const { id } = await lab.supervisor.spawn(lab.assignment({ root, check: sh("true") }));
  release();
  const { state: verdict } = await run(lab, id);
  const after = state(root);
  fs.chmodSync(path.join(lab.stateDir, "frozen"), 0o700);
  fs.chmodSync(root, 0o700);
  assert.equal(after, before, "discarding a copy changed the live root");
  assert.equal(verdict, "unverified");
});

test("a root that was replaced by a link only while it was copied is never done, and nothing live is touched", async (t) => {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-replaced-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  replaceCp(t, outer, 'ln -s "$5" "$6"'); // what cp makes of a link
  const { lab, root, release } = await world(t, "");
  git(repository(root), "worktree", "add", "-q", path.join(lab.dir, "linked"));
  const { id } = await lab.supervisor.spawn(lab.assignment({ root, check: sh(TAMPER) }));
  const before = state(root);
  release();
  const { state: verdict, reason } = await run(lab, id);
  assert.equal(state(root), before, "judging changed the live root");
  assert.equal(verdict, "unverified");
  assert.match(reason ?? "", /is not a directory/);
});

test("a root that is replaced while its copy is made private is not checked", async (t) => {
  const [, script = "", moved] = REPLACEMENTS[0] ?? [];
  const outer = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-replaced-"));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const hook = path.join(outer, "hook.sh");
  replaceProgram(t, outer, "touch", `test ! -f ${hook} || sh ${hook}; exec /usr/bin/touch "$@"`);
  const { lab, root, swap, release } = await world(t, script);
  fs.mkdirSync(path.join(root, "sub"));
  fs.writeFileSync(path.join(root, "sub/.git"), "gitdir: /nowhere\n"); // left out, which takes touch
  const marker = path.join(lab.dir, "checked");
  const { id } = await lab.supervisor.spawn(lab.assignment({ root, check: sh(`echo > ${marker}`) }));
  fs.writeFileSync(hook, `rm ${hook}; ${swap}`);
  release();
  const { state: verdict, reason } = await run(lab, id);
  assert.ok(fs.existsSync(moved?.(root) ?? ""), "control: the root was replaced");
  assert.equal(fs.existsSync(marker), false, "a check ran on a copy made of two directories");
  assert.equal(verdict, "unverified");
  assert.match(reason ?? "", REPLACED);
});

test("a root in whose place an identical directory was compared is never done, even if it is put back", async (t) => {
  const { lab, root, release } = await world(t, REPLACEMENTS[1]?.[1] ?? "");
  const { lstat, open } = fs.promises;
  let swapped = false;
  let restorePending = false;
  let id: RunSnapshot["id"] | undefined;
  t.mock.method(fs.promises, "lstat", async (...args: Parameters<typeof lstat>) => {
    const found = await lstat(...args);
    if (!swapped && id !== undefined && String(args[0]) === root && lab.supervisor.check(id).check !== undefined) {
      swapped = true;
      restorePending = true;
      execFileSync("sh", ["-c", 'mv "$1" "$1-moved" && /usr/bin/cp -a "$1-moved" "$1"', "sh", root]);
    }
    return found;
  });
  t.mock.method(fs.promises, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    if (restorePending && String(args[0]) === root) {
      execFileSync("sh", ["-c", 'mv "$1" "$1-other" && mv "$1-moved" "$1"', "sh", root]);
      restorePending = false;
    }
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  id = (await lab.supervisor.spawn(lab.assignment({ root, check: sh("true", 60_000) }))).id;
  release();
  const { state: verdict, reason } = await run(lab, id);
  assert.equal(swapped, true, "control: the root was replaced and restored during comparison");
  assert.equal(verdict, "unverified", "another directory was compared");
  assert.match(reason ?? "", REPLACED);
});

test("a root given through a link stays the directory it was, wherever the link leads later", async (t) => {
  const { lab, root, release } = await world(t, "");
  const link = path.join(lab.dir, "link");
  fs.symlinkSync(root, link);
  const { id } = await lab.supervisor.spawn(lab.assignment({ root: link, check: sh('test "$(cat a.txt)" = good') }));
  fs.rmSync(link);
  fs.symlinkSync(lab.dir, link);
  release();
  const found = await run(lab, id);
  assert.equal(found.state, "done", found.reason);
  assert.equal(found.root, root);
  assert.equal(read(root, "a.txt"), "good");
});
