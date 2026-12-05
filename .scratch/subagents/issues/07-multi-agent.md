# 07: Several writers at once

**What to build:** Writers never share a tree, and integration is serial and re-verified.

**Blocked by:** 04, 05, 06

**Status:** done (merged 76c8336; fix 21b88ac). Open: two-runs-one-file test, mutants. (audit 2026-12-05)

- [x] each writer gets its own worktree from a recorded base; dirty parent changes are refused or recorded, never lost
- [x] capacity is enforced without races; excess runs queue in order; cancel works while queued
- [x] leases on named resources (database, port) are exclusive and released on every terminal state and after a crash
- [x] integration is serial; a textual conflict stops with both versions preserved
- [x] a textually clean but semantically broken merge is caught by the post-merge check and rolled back
- [ ] two runs editing one file lose no edit (open: no test for two runs editing one file)
- [x] abandoned worktrees are reported; one with unmerged work is never deleted automatically
- [ ] mutants: shared worktree; no post-merge check; capacity check after an await (open: no mutant run recorded)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- Integration merges into a separate result branch, never the checked-out branch or its files.
- Integration is refused if there are staged, unstaged, untracked or submodule changes. Ignored files are allowed and never touched.
- Each writer gets its own copy without access to the real `.git`, not a linked Git worktree. "Worktree" in the criteria above means such a copy.
- The queue is strictly first come, first served, even if a job waiting for a resource holds up later ones.
- One check, configured by the user, runs on the merged result; without one, integration is refused.
- Disk limits are configurable; a new writer is refused when one is reached.
