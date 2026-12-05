# 04: Crash of the child, the supervisor or the PC

**What to build:** After any death, the next supervisor explains what happened, and never repeats work unasked.

**Blocked by:** 03

**Status:** done (merged 71c3657; fixes 6597166, 61d7c12). Mutants run 2026-12-05: all 4 killed (ledger 1428, 1430, 1432, 1434). (audit 2026-12-05)

- [x] SIGKILL the supervisor at each journal step: after restart every run has exactly one terminal state
- [x] a torn final journal line is dropped and earlier records survive; corruption in the middle is reported, not skipped silently (torn tail is left in place and ignored (owner))
- [x] one live supervisor per state directory; a dead owner never blocks a successor; pid reuse is not mistaken for the owner (kernel lock (owner), so pid reuse does not apply)
- [x] leftover processes are ended only when pid AND start time AND boot id match
- [x] a private assignment file left by a crash is removed, but only once its owner is proved dead (pid AND start time AND boot id); a live owner's file is left alone
- [x] restart re-runs nothing; resume is explicit, replays the original restricted loadout, and links to the old run
- [x] resume detects and reports a tree changed since the last durable point
- [x] mutants: auto-resume; match by pid only; skip fsync ordering; ignore a torn tail (all killed: auto-resume 1428 by resume.test.ts; pid only 1430 by recovery-reaps.test.ts; fsync 1432 by journal.test.ts; torn tail 1434 by journal.test.ts)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- A run without a recorded ending becomes `interrupted` after a crash, even if its check had passed.
- The owner of a state directory is held by a kernel lock, on local disks only; network disks are refused. The mechanism is in the round 3 decision below. Children must not inherit the lock.
- Resume is a new linked run from the last saved tree, and is refused if the tree has changed since.
- If removing a private assignment file fails, the run ends normally, the failure is recorded in the journal and in the result, and removal is retried at the next start (recording is ticket 01's, the retry this ticket's).

A torn final line is left in place and ignored, and a new segment is started: the journal is append-only, so nothing is truncated (coordinator's correction of the draft plan).

Decided by the user on 2026-11-24 (round 3):

- Lock: node opens a descriptor on the state directory itself; `/usr/bin/flock -n <fd>` locks it and exits; the kernel keeps the lock while node holds the descriptor. This replaces the earlier suggestion of a small helper. Children must not inherit the descriptor.
- Required cases, all untested so far: missing `flock`, read-only and full directory, network disks, the directory being replaced, journal fencing.

A coordinator probe on XFS (not gate evidence): for a file and a directory, one owner in 20 of 20 tries, a stopped owner was not overtaken, and SIGKILL freed the lock while a child lived. A leaked descriptor kept the lock held in 20 of 20. Unlinking a lock file allowed a second owner (one run), which is why the directory itself is locked.
