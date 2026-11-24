# 01: A run that uses tools, finishes, and is verified

**What to build:** Spawning an assignment starts a real child that uses tools and calls `finish`; the supervisor runs the check on a frozen copy and reports `done`. Every fact is journaled before it is announced.

**Blocked by:** None (can start immediately)

**Status:** ready-for-review

- [x] spawn resolves before the run ends; the child really edits a file in its root
- [x] a passing check gives `done`; no check gives `unverified`; a failing check never gives `done`
- [x] the check runs on a frozen copy: the copy is judged, and the root is unchanged by judging
- [x] a check that times out or cannot start gives `unverified`, never `failed` (I7)
- [x] the terminal record is fsynced before wait/subscribe sees it, and is written exactly once (I1)
- [x] finish arguments are validated; an empty summary is rejected and the child may retry
- [x] close() leaves no process behind
- [x] mutants: skip the check; judge the live root; announce before journaling; map verifier timeout to failed

## Evidence
Raw red and green output: `docs/evidence/ticket-01/NN-red.txt`, `NN-green.txt`. **All reds predate the ledger**, so none of these criteria has a ledger red; they were run on the first version of the code (commit 888c948) and the code was then refactored to the binding rules under green tests (`14-refactor.txt`: 58 pass, 0 fail). `12-red` has no separate green file; its first green is in `14-refactor.txt`, as are the greens of `13-red`. An earlier run of `12-red` was interrupted while hung in test cleanup and was rerun.

| Criterion | Test | Red output |
|---|---|---|
| spawn before end; real edit | run: "spawn resolves before the run ends, and the child really edits a file" | 01: `Error: not implemented` (stub) |
| pass / none / fail | check: "a passing check makes the run done", "a failing check never gives done"; run: "with no check..." | 02: `+ 'unverified' - 'done'` |
| frozen copy | check: "judging leaves the root unchanged", "the check judges a frozen copy", links, linked worktree | 03: `+ 'tampered\n' - 'good'` |
| verifier fault | check: "a check that times out / does not exist / is not executable / is not found by its shell / is killed by a signal is unverified" | 05: `+ 'failed' - 'unverified'` |
| fsync before announce, once | journal: "the terminal record is fsynced before subscribe, wait or list..."; journal-failure | 06: `there is a journal` (missing journal; the precise red is mutant T3) |
| finish validation | finish: 7 rejected shapes, plus "a rejected finish is never a claim" | 09: `1 !== 2` |
| close | close: 4 tests | 07: `processes left behind` |

Some tests passed on first run because pi's own schema validation already covered them (finish: missing summary, unknown status, missing evidence, non-text summary) or the earlier code did: they have no red. A later assertion that a late cancel is recorded as refused was also added after the code; mutant "refused events dropped" covers it.

Ledger (entries 1-8): green baselines, then mutants; after each, `git checkout -- src` and an empty `git status` (`ledger-run.txt`). `--expect` was the test name, which is printed on pass too; that the test failed was read from the stored output:
- skip the check: 10 check tests fail, first "a passing check makes the run done", "a failing check never gives done"
- judge the live root: "judging leaves the root unchanged", "the check judges a frozen copy", links, linked worktree
- announce before journaling: "the terminal record is fsynced before..."
- verifier timeout -> failed: "a check that times out is unverified"
- wall limit never lifted: "the wall limit is the child's"

29 further mutants, run outside the ledger in a scratch copy, were all caught (`mutants-summary.txt`, diffs and output in `mutants.txt`). Read it with care: failures of "the wall limit is the child's" there are noise (first a 6 s limit under load, since raised to 15 s; then the runner's 40 s per-file limit); "127 -> failed" was rerun after a load spike; "root may hold state dir" ran while I replaced node_modules, and only its `Missing expected rejection` is its own.

`npm run verify` at 0351665 (only this file changed since), three consecutive runs: pass 109, fail 0, exit 0 each; 105 s, 93 s, 325 s (the machine was shared with another worktree's suite).

## Comments
Readings taken where the spec was silent:
- **The root changes while judged**: the check passes on the copy, but the verdict is `unverified`, because I2 says `done` covers exactly the reported tree. Top-level `.git` is not part of the tree identity (git rewrites it). A user editing the root during a check therefore gets `unverified`.
- **Exit 126/127 and death by signal** are `unverified`: by shell convention the command did not run. A child that deletes a script the check needs also lands here: never `done`, but not `failed` either. Ticket 06 should know.
- **`blocked`** ends as `blocked` without running the check; ticket 02 adds the check and challenges.
- **A linked worktree's `.git` file is not copied**, or git in the check would write to the real repository. Checks that need git will not find one there (ticket 07).
- **A root that contains the state directory is refused**, so a child cannot reach the journal. This rules out `.state/` inside the repo being worked on.
- **If the journal cannot be written** the run has no announced ending: processes are ended, `wait` rejects, the last durable state stays visible, spawn refuses.
- **The task is one process argument**, hence at most 32768 characters, and visible in `ps` to other users of the machine.
- Each journal segment starts its own hash chain; a chain across segments needs reading old ones (ticket 04). Session persistence (`--no-session` now) is also for 04.
- The spec fixes `spawn` to `Promise<{id, reused}>`, so a refused assignment rejects, although CODE_STYLE asks for tagged unions; internally it is one. `wait` at `timeoutMs` resolves with current snapshots.
- `tsconfig.json` now has `"lib": ["es2024"]` for `Promise.withResolvers` (in Node 22.19).
- `npm run rules` rejected the `yield` statements of a typed `AsyncGenerator` as `any`. I had no way to type them, so the generator became a function returning an array.

Not proven: descendants that leave the check's process group (ticket 03); the supervisor-side re-validation of a claim (the real extension never sends a bad one); grep and find at the guard; power loss itself (fsync is observed at the system call interface, in process). An injectable clock is left to ticket 03, so the wall-limit test takes 17 s of real time.
