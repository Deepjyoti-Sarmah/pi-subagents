# 07: Several writers at once

**What to build:** Writers never share a tree, and integration is serial and re-verified.

**Blocked by:** 04, 05, 06

**Status:** done (merged 76c8336; fix 21b88ac). Two-runs-one-file test and mutants closed on branch t07-rest (2026-12-05).

- [x] each writer gets its own worktree from a recorded base; dirty parent changes are refused or recorded, never lost
- [x] capacity is enforced without races; excess runs queue in order; cancel works while queued
- [x] leases on named resources (database, port) are exclusive and released on every terminal state and after a crash
- [x] integration is serial; a textual conflict stops with both versions preserved
- [x] a textually clean but semantically broken merge is caught by the post-merge check and rolled back
- [x] two runs editing one file lose no edit (ledger 1427 green: two concurrent coordinator runs, different lines both survive; same line rejects with textual conflict and keeps the losing copy as abandoned; 1429 mutant: integration from writer base instead of the result branch drops an edit)
- [x] abandoned worktrees are reported; one with unmerged work is never deleted automatically
- [x] mutants: shared worktree (ledger 1431, killed); no post-merge check (1433, killed); capacity check after an await (survived the old tests, 1436; new test "capacity holds once every pending callback has run" red with the mutant 1435, green after restore 1439)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- Integration merges into a separate result branch, never the checked-out branch or its files.
- Integration is refused if there are staged, unstaged, untracked or submodule changes. Ignored files are allowed and never touched.
- Each writer gets its own copy without access to the real `.git`, not a linked Git worktree. "Worktree" in the criteria above means such a copy.
- The queue is strictly first come, first served, even if a job waiting for a resource holds up later ones.
- One check, configured by the user, runs on the merged result; without one, integration is refused.
- Disk limits are configurable; a new writer is refused when one is reached.
