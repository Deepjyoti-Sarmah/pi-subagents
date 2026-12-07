# 01: A run that uses tools, finishes, and is verified

**What to build:** Spawning an assignment starts a real child that uses tools and calls `finish`; the supervisor runs the check on a frozen copy and reports `done`. Every fact is journaled before it is announced.

**Blocked by:** None (can start immediately)

**Status:** done (2026-12-08). Signed off by the owner; `npm run verify` clean: 1258 tests, 1258 pass, exit 0.

- [x] spawn resolves before the run ends; the child really edits a file in its root
- [x] a passing check gives `done`; no check gives `unverified`; a failing check never gives `done`
- [x] the check runs on a frozen copy: the copy is judged, and the root is unchanged by judging
- [x] a check that times out or cannot start gives `unverified`, never `failed` (I7)
- [x] the terminal record is fsynced before wait/subscribe sees it, and is written exactly once (I1)
- [x] finish arguments are validated; an empty summary is rejected and the child may retry
- [x] close() leaves no process behind
- [x] no assignment text in any process argument or environment; it reaches the child in a private file, bounded, removed at the end, and any damage to it fails closed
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

29 further mutants, run outside the ledger in a scratch copy, were all caught (`mutants-summary.txt`; the raw output, 381 KB, was deleted and is in git history before this change). Read it with care: failures of "the wall limit is the child's" there are noise (first a 6 s limit under load, since raised to 15 s; then the runner's 40 s per-file limit); "127 -> failed" was rerun after a load spike; "root may hold state dir" ran while I replaced node_modules, and only its `Missing expected rejection` is its own.

`npm run verify` at 0351665 (only this file changed since), three consecutive runs: pass 109, fail 0, exit 0 each; 105 s, 93 s, 325 s (the machine was shared with another worktree's suite).

### Private assignment file (ledger)
Reds 9-18, greens 19-28, mutants 29-35, all in `test/private-assignment.test.ts`. Mutants: task in argv, mode 0644, file not removed, integrity check skipped and others. `childlink` (the child following a symlink) survived, its test was then written, and entry 73 catches it.

### Independent review of 0d6cbb5
Items 1-11 are fixed, all reproduced except item 6, where nothing was broken. The copy (items 1, 4, 9): reds 36-42, greens 43-49. Items 2-11: reds 50-60, greens 61-71 (same labels).

| Item | Test | Red |
|---|---|---|
| 1 times | frozen-copy: "a check sees the times of the root, so a build tool rebuilds what the child made stale", "the times of files, directories and links in the copy are the root's, to the nanosecond" | 36, 37 |
| 2 path pi rewrites | "a child cannot leave its root through a path that pi would rewrite", "a root whose path pi would rewrite is refused" | 52, 60 |
| 3 cannot start | "a child that cannot start because ... ends its run, exactly once" (3), "thousands of scope entries reach the child", "spawn refuses more scope than a child can be told", "...a check argument that no process can be given", "an agent type with ... is refused" | 50, 55-57 |
| 4 copy escapes (narrowed: the rest is ticket 03's filesystem criterion) | frozen-copy: "no link to a file inside the root leads a check into the live root...", "a link to a directory that holds the root cannot be frozen...", "git in the copy does not reach the real repository of a nested worktree or submodule", "git in the copy of a main worktree works in the copy..."; two check tests retitled to claim only that | 38-40 |
| 5 overlap, bind mounts | "a root that is, by a bind mount, ... is refused" (5) | 59 |
| 6 I2 | frozen-copy: "a root that changed in ... while its check passed is unverified", "the judged tree is the copy's, not the live root's..."; child-process: "a finish whose details are not a claim claims nothing", "a finish that failed claims nothing", "the root is compared only once the child cannot change it any more" | none: the code was right and untested; mutants 89, 90, 92, 101-104 |
| 7 other spelling | "a child that asks for a missing file ... is not given what another spelling links to" (3) | 53 |
| 8 search in git | "searching shows nothing of git's metadata, at any depth, and all the rest" | 54 |
| 9 judging deadline | frozen-copy: "freezing counts towards the check's time...", "cancelling a run stops the freezing of its root...", "reading one huge file ends when the check's time is up" (no red counted) | 42 |
| 10 endless record | "a child that sends a record without end is stopped, with a clear reason", "a record of many megabytes is read in time that grows with its length" | 51 |
| 11 wait timeout | "wait refuses N as a timeout" (5) | 58 |

The tests added for surviving mutants are in `check-process`, `child-process`, `guard`, `frozen-copy`, `interface` and `journal`. They passed on first run, so each is proved by its mutant, not by a red. Mutant runs of this round are ledger entries 73-112. **Entry 72 is not evidence**: it ran while another loop of mine was changing the same tree, and the same mutant was run again as entry 75. Each of those was caught by an expected failure. Three survive, and are equivalent through the interface:
- the child's tool allowlist removed: pi's own `--tools` already refuses the other tools;
- the child's own Claim check removed: pi validates the parameters against the same schema first;
- the "internal error" crash ending removed: every failure now known is turned into an outcome before it gets there (red 50 was the way in). It is kept for the unforeseen ones.

Four mutants were first refused by the ledger and then recorded: pipe drain, refusal, freeze abort (they failed, but with other text than I had stated: 109-111) and stdout drain (it survived; its test was then written: 112). The "pipe drain", "refusal" and "freeze abort" failures are a wait that never ends or a process that is gone by then.

### Independent review of 2e2910c
Reds 113-133, greens 134-154 (same labels), later greens 155-159 and 187. All processes are now started by one module, `src/adapters/process/start-process.ts`.

| Finding | What reproduced | Test |
|---|---|---|
| A descendant holds a pipe | stderr, for the wall limit, cancel and close. Not stdin or stdout: those passed; mutant 160 shows that stdout is tested | child-process: the tests of descendants that hold a pipe |
| B no descriptors left | all three: child, check, freezing tool; the supervisor died of an uncaught error | `test/file-descriptors.test.ts` |
| C write through a link | `config` and `config.worktree` as links, to outside and into the root. No other write through a link was found: the directories changed and the links replaced are entries listed without following links, `rm` and `touch -h` act on links themselves | frozen-copy: "a work tree named in config, which is a link to ..." and the audit test of the times outside |
| Root's mode, setuid, setgid, sticky | all were called `done`; now in the tree identity | frozen-copy: "... the mode of the root itself", "... the setuid bit", ... |
| Link targets that are not UTF-8 | called `done`; now `unverified` | frozen-copy: "a link whose target is not UTF-8 ...", "a link that leads through ..." |
| File swapped for a FIFO | hung past the deadline; also a git configuration that is a link to a FIFO | frozen-copy: "a file that becomes a pipe ...", "a git configuration that is a link to a pipe ..." |

Found besides: node's error text put an environment value that contains a NUL into the journal (133, 154, mutant 167).

Survivors named by the reviewer, now tested. Nothing was broken, so they have no red, only mutants: `commondir` (168, 189), `worktrees` (188), `config.worktree` (169), `timeoutMs: left` (183), remove before stop (184), no removal when start throws (185), size check (186; the sha256 is what protects, the size check gives the clearer reason). The same holds for the file swapped for a link (182).

The other mutants of this round are 161-166, 170-181 and 190-194; 187 is a green, not a mutant. `gitdir` was dropped from the pointers: no git directory without `commondir` needs it removed, and its mutant survived. Two mutants are equivalent: following `.git` links when detaching (they are removed before), and the entry kind in `tree-id.ts` (only a mode-000 file, which cannot be read, could be confused with a link; kept). Six mutants were first refused by the ledger and then recorded with a corrected mutant, test or expected text: "stdin assumed" and "stdout assumed" (190, 191), "spawn may throw" (192), "keeps worktrees" (188, the test was too weak), "repositories not last" (194, the mutant had no effect), "open waits" (193, the test's own timeout came first). Entry 189 repeats 168. The test of swapped files was then made faster (46 s of its 50 s were used), and its mutants were run again: 195-197, green 198.

The bind-mount tests now fail when `unshare` is missing, run with a PATH without it: 5 failures, "not tested, for want of a user namespace that may mount".

### Independent review of 1f7e67a
Reds 199-209, greens 287-297 on the final code (same labels); red 222, green 223. Greens 210-220 are of an earlier state of the change, and entry 221 is void (its test did not reach the replaced program). Mutants 224-286, run after the last code change; all 63 are caught.

| Finding | What reproduced | Test |
|---|---|---|
| 1 root replaced by a link | yes, and also: by another directory, and an ancestor by a link, before, during and after the copy and the comparison. The root is now pinned at acceptance as path, device and inode, and compared before anything is written in the copy and around each reading | `test/replaced-root.test.ts` (199-207) |
| 2 a git configuration that cannot be read | failed open; now only a missing file is an empty one | frozen-copy: "a git configuration that cannot be read ..." (208, 209) |
| 3 claims | both were too strong; the port and the limits below are corrected | |
| 4 surviving mutants | each has a test that passed at once and is proved by its mutant (268-286), DRAIN_MS=0 and `ended` at exit included (278-281) | check-process, child-process, frozen-copy |
| 5 fixed sleeps | both are now conditions | |
| 6 run that failed under load | not with the old code: 4 runs under 24 busy loops passed, none near its deadline but "a file that becomes a pipe ..." (40-55 s of its time). The new code failed 1 of 3: "a copy was left behind" | below |

Found by item 6, a defect since the first version: `fs.rm` rejects at the first read-only directory while its other removals go on, so the `chmod -R` that followed saw files vanish, failed, and the copy stayed (5% of tries in isolation, read-only directories only; litter, never a wrong verdict). Now the copy is opened up first and a failed chmod does not stop the removal (222, 223; mutants 262, 263).

Equivalent, so untested: one of the two places that detach a repository (removing either leaves the other); `stat` for `lstat` in `tree-id.ts` (the pin refuses the link first); `throwIfAborted` after a tool's exit (a killed program already rejects), which was therefore removed.

### Independent review of 386ce48
Reds 298-302, greens 384-388 on the final code and tests (303-307 are of earlier tests); greens 308, 309, 389, 390 of tests that passed at once or were rewritten. Mutants 312-371 are the earlier set, rerun; 372-383 and 391-406 are of this change. All are caught. The tests were corrected between 383 and 391: seven mutants were refused by the ledger at first, three for the hard links (the link was removed before `chmod -R` could reach it), three for the mounts (the script died before it could report) and one for the swapped directory. 391-406 are the final ones.

| Finding | What reproduced | Test |
|---|---|---|
| 1 `chmod -R` changes hard-linked files | yes, all three. A copy is now removed by a walk of its own (`remove-tree.ts`): only directories get another mode, through an open handle, parents first; no link is followed | `test/discarded-copy.test.ts` (298-300), mutants "opens files too" and "fallback to chmod -R" 391-396, 397-400, 404, 405 |
| 2 mounts in a copy | yes, if the supervisor sees the mount, of the same device too. A walk that meets another mount, told by its mount id, stops; the copy stays | 301, 302; mutants 401-403 |
| 3 `${ino}` survived | no red: the code was right | "a root over which another filesystem was mounted ..."; mutant 406 |
| 4 nits | `resolve-directory.ts` uses `AcceptedRoot`; 279 and 281 rerecorded with a meaningful text as 364, 366 | |

"a copy is discarded ... though a file in it went away" replaced the program `chmod`, which is not used any more; it now makes a file go away after its directory was listed, with that as its control (mutant 381). Its other assertions are the same.

### Independent review of d1d5332
Tests only; `src/` is unchanged. There are no reds, as the code was right. The survivors were reproduced first: `chmod` by name, no `O_DIRECTORY`, and `leak`, which passed `file-descriptors.test.ts` too. Mutants of the final tests, all caught: 407-420 the earlier ones of `discarded-copy`, rerun; 421-429 below. Greens on the final tree 430-436.

| Finding | Test in `test/discarded-copy.test.ts` |
|---|---|
| 1 a directory opened up by its name | the swap tests are also run with a read-only directory (the writable cases stay), and the directory outside has mode 0755: mutant 425, and 422, 424 |
| 2 opens what is not a directory | "... a directory is replaced by a hard link just before it is opened ...": mutant 426 |
| 3 descriptors left open | "a copy is discarded without leaving a directory of it open" 427; also if discarding fails, 428 |
| 4 going on after a failure | "discarding a copy stops at the first entry that cannot be removed ...": mutant 429. The failure is made, in `unlink` |
| 5, 7 limits | below |
| 6 message of `namespace.ts` | it first tries whether it may mount; a script that fails is told as that |

The swap tests restore modes when they fail. Their assertion's text now names the case ("discarding a copy changed what is outside: ..." for "discarding a copy followed a link"), so that each mutant has its own expected text.

### Independent review of 08d5ca1
Tests only; `src/` is unchanged and there are no reds, as the code was right. Both mutants passed all 14 tests of `discarded-copy` before. Greens on the final tree 439-442.

| Finding | Test in `test/discarded-copy.test.ts` |
|---|---|
| 1 the walk starts with the copy's own mount | a directory is mounted over the copy itself: mutant 437. The verdict is `done`: the judged tree is told before the check runs, the check exits 0, and the root is compared afterwards and is the same |
| 2 opened up before the mount is compared | the mounted directory is itself read-only (0555): mutant 438. What is compared included the mode of the mount root already |
| nits | `interface.test.ts` tells a script that fails from a namespace that may not mount |

Every mount test now has a control that the mount was still there after discarding. After these changes the implementor ran only `discarded-copy` and `interface`; the full set of mutants and the runs under load were not run.

### Independent review of 9250b29
The coordinator ran `npm run verify` on 9250b29: 290 of 290 pass. The reviewer approved exactly that commit, and left mutants that survive. Tests only since then; `src/` is unchanged and there are no reds, as the code was right. Each mutant below passed all 16 tests of `discarded-copy` before, but for mask `0o500`, which was caught already. Green on the final tree 460 (456 is of an earlier form).

| Finding | Test in `test/discarded-copy.test.ts` |
|---|---|
| 1 masks `0o300` and `0o600` | a directory lacking only read and one lacking only search, in the test with nested directories: mutants 443, 444 (445: `0o500`) |
| 2 going on after a failed subdirectory, after EPERM, after EACCES | "discarding a copy stops at the first ..." for a subdirectory and for each code: mutants 446-448. Its text names the case now, so "after any failure" 449 and "leaks if discarding fails" 450 were rerun |
| 3 the entry is opened up after EACCES | "discarding a copy opens up no hard link whose directory is shut meanwhile": mutant 451. The directory is shut in a replaced `unlink`, which then fails of itself; the mutant opened up the file outside |
| 4 a mount that cannot be told is taken for the same | "... where the mounts cannot be told ...": mutant 455 (452, of an earlier form). The line `mnt_id` is taken out of what `readFile` gives |
| 5 the directory is listed by its name | the swap tests also ask that the directory that was opened is emptied: mutant 457 (453, of an earlier form); "opened up by its name" 458 (454) was rerun. No effect outside is shown, only that the wrong directory is listed |
| 5 the last `rmdir` as `fs.rm(recursive)` | the swap tests also ask that what came into a directory after it was listed is still there: mutant 459. No effect outside is shown: with a mount over the directory being emptied, node's `fs.rm` left what was mounted alone (tried; that test passed with the mutant and was not kept). `fs.rm` walks by name, so a surviving process could perhaps swap a directory for a link within it; that was not tried |

Only `discarded-copy`, the types, the rules and the ledger's own check were run after these changes; `npm run verify`, the full set of mutants and the runs under load were not.

### Private file that cannot be removed (round 3)
`run_ended` in the journal and the snapshot have an optional `privateFileRemovalFailure`, which holds an error code only. It is part of the ending's own record, so that no crash lies between the two; journals without it stay valid. The verdict is the same as without the failure. The file is now removed when the run releases what it holds, for a child that was stopped, could not be started, or whose start threw.

Reds 500-507, greens 508-515, mutants 516-533 in `test/private-file-removal.test.ts`, `test/journal-failure.test.ts` and `test/private-assignment.test.ts`: all 18 are caught by an assertion, none by a timeout or crash. Raw: `docs/evidence/ticket-01/15-private-file-removal-mutants.txt`, and `...-load.txt` for 20 repeats of six files beside twelve busy loops.

- The first greens for the verdicts were refused: the test was wrong (it compared an undefined `reason` and key order with JSON). It was corrected, the product change taken out, and all reds recorded again on the old product; 490-499 are of the earlier form.
- The tests for the code only and for the warning were written after the product code; their reds are on the product without it. "... somebody else removed is gone ..." has no red (523). The text for what was planted came later too (526, 527).
- The very first try of the new test, outside the ledger, was started at 3,749,688 kB of available memory, below the floor.

### Holes 1-3 of the draft tests
Run once on c73c23b in an uncommitted copy, without ledger entries; nothing is fixed here. All three fail as suspected, so the limits are real: `docs/evidence/ticket-01/16-holes-1-3.txt`.

### Limits
- Not an OS boundary: the guard can be raced between judging and use; the check runs as the user with the live root and the real git directories reachable by absolute path (ticket 03).
- Tree identity includes the permissions of the root itself, and setuid, setgid and sticky bits. It leaves out modification times, owners, extended attributes, and the contents of `.git` at any depth. A link to a directory that holds the root gives `unverified`, as do names and link targets that are not UTF-8.
- The copy's git is detached only as far as tested: an `[include]` in its config, or the config of a submodule under `.git/modules`, may still name a live work tree or a path outside. Links to outside the root (also `.git/objects` or refs) are kept, so a check can write through them (ticket 03). Copying, judging and discarding write through neither links, hard links nor mounts that they find; what a surviving process of a check does to the copy meanwhile is held off only where a copy is discarded.
- Once a child or check has exited, its pipes are cut after 500 ms. pi starts in the supervisor's group and is killed alone, so any descendant of pi lives on. Of a check, whose group is killed, a descendant that left the group does (ticket 03).
- The root is pinned in memory only (ticket 04), between admission reading its path and its identity there is a moment, and a directory that is deleted and made again may get the same inode (its contents are still judged). A root that is swapped and put back between two checks of the pin is not noticed; copying may then have read the other directory, and the comparison decides on the contents. The directory a child starts in is not checked against the pin. On a filesystem with unstable inodes a run is `unverified`.
- A copy is removed as well as can be; what cannot be removed stays in the state directory. A copy in which something is mounted stays: what is mounted is neither changed nor removed. So does a directory of another user whose owner may not read, write and search it, even if it is empty: it cannot be opened up. Removing stops at the first entry that fails. It needs Linux's `/proc`, holds one descriptor for each level of directories, and has no time limit. It is about 4 to 5 times as slow as `chmod -R` and `fs.rm` were: 5,000 directories with 30,000 files took 3.5-3.7 s against 0.7-0.8 s on tmpfs, and 4.8-5.1 s against 1.1-1.2 s on disk, on a machine with 12 cores and a load of 7-13; the reviewer measured 8.3-14.9 s against 1.4 s on a busier one (ticket 10).
- Search results: grep lines that look like `.git` paths are dropped even when they are not; matches in `.git` use up grep's match limit; `ls` shows the name `.git` only.
- A bind mount from deeper than one level inside the state directory is not recognised as the state directory.
- The 1 TB sparse file test is not counted as a red.
- A process of the same user can read the 0600 file, the journal and /proc. Visible in argv or env: model, tool names, the root as cwd, the private file's path, size and sha256. A check's argv is visible while the check runs.
- The mode of the state directory itself is not checked. A supervisor that crashes leaves the private file behind (ticket 04).
- A private file that could not be removed stays and is told of; the next start does not try again, and the product does not read the fact back (ticket 04). If the journal cannot be written there is only a process warning. If the directory of private files was moved away, the file counts as removed (ENOENT).
- A child may change the script its check runs, as the default scope is the whole root: the run was `done` (ticket 06).
- A file outside the scope that changes is not noticed, as the scope is not compared at the end: a write through a hard link in scope changed one, and the run was `done` (ticket 06).
- A write to a file in the root that was hard-linked to a file outside the root before changes the file outside (ticket 06).

## Comments
Readings taken where the spec was silent:
- **The root changes while judged** (confirmed by the coordinator): the check passes on the copy, but the verdict is `unverified`, because I2 says `done` covers exactly the reported tree. Top-level `.git` is not part of the tree identity (git rewrites it). A user editing the root during a check therefore gets `unverified`.
- **Exit 126/127 and death by signal** are `unverified`: by shell convention the command did not run. A child that deletes a script the check needs also lands here: never `done`, but not `failed` either. Ticket 06 should know.
- **`blocked`** ends as `blocked` without running the check; ticket 02 adds the check and challenges.
- **A linked worktree's `.git` file is not copied**, or git in the check would write to the real repository. Checks that need git will not find one there (ticket 07).
- **A root that contains the state directory is refused**, so a child cannot reach the journal. This rules out `.state/` inside the repo being worked on.
- **A root given through a link** is resolved once, at spawn; afterwards only the resolved path counts, and that link may change.
- **If the journal cannot be written** the run has no announced ending: processes are ended, `wait` rejects, the last durable state stays visible, spawn refuses.
- **The assignment (task, scope, check) is in a private file**, 0600 in a 0700 directory, removed once nothing of the run is alive, before its ending is recorded; if that fails, the ending says so. Each field is bounded at admission; see the limits below.
- Each journal segment starts its own hash chain; a chain across segments needs reading old ones (ticket 04). Session persistence (`--no-session` now) is also for 04.
- The spec fixes `spawn` to `Promise<{id, reused}>`, so a refused assignment rejects, although CODE_STYLE asks for tagged unions; internally it is one. `wait` at `timeoutMs` resolves with current snapshots.
- `tsconfig.json` now has a `lib` for `Promise.withResolvers` (in Node 22.19): the default one with es2024 for es2023. It was `["es2024"]` alone, without the DOM types; after main was merged in, six tests of `tools/rules.ts` failed for it, as their examples use `Response` and `WebAssembly` (also at the merge, e25fe79; main passes).
- `npm run rules` rejected the `yield` statements of a typed `AsyncGenerator` as `any`. I had no way to type them, so the generator became a function returning an array.

Not proven: descendants that leave the check's process group, and any of pi (ticket 03); power loss itself (fsync is observed at the system call interface, in process). An injectable clock is left to ticket 03, so the wall-limit test takes 17 s of real time.

Decided by the user on 2026-11-24 (round 3):

- This ticket fixes the private-file removal failure, failing test first: the run ends normally and the failure is recorded in the journal and the result. The gate exception does not cover this change. The retry at next start is ticket 04's.
- Known limits of this ticket, fixed in 06: the default scope lets a child rewrite its check; no final scope comparison; a write through a pre-existing hard link changes a file outside the root.

## Hard-link discard tests (2026-12-08)

The four hard-link tests in `test/discarded-copy.test.ts` had failed since checks became contained (ticket 06, 158640a). A contained check sees its copy as its own bind mount, and Linux refuses a hard link across mounts (EXDEV), so the check's `ln` failed before discarding was ever reached. Only an uncontained check (no bwrap, `allowUncontained`) can hard-link out of its copy, so those four tests now run that way, where discarding is still the only guard; their controls (link count 2, EACCES) show the case is reached. A new test, "a contained check cannot hard-link a file from outside its copy", shows the contained case. The file is 23/23 green.
