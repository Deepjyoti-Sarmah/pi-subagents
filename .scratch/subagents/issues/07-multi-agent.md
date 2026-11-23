# 07: Several writers at once

**What to build:** Writers never share a tree, and integration is serial and re-verified.

**Blocked by:** 04, 05, 06

**Status:** ready-for-agent

- [ ] each writer gets its own worktree from a recorded base; dirty parent changes are refused or recorded, never lost
- [ ] capacity is enforced without races; excess runs queue in order; cancel works while queued
- [ ] leases on named resources (database, port) are exclusive and released on every terminal state and after a crash
- [ ] integration is serial; a textual conflict stops with both versions preserved
- [ ] a textually clean but semantically broken merge is caught by the post-merge check and rolled back
- [ ] two runs editing one file lose no edit
- [ ] abandoned worktrees are reported; one with unmerged work is never deleted automatically
- [ ] mutants: shared worktree; no post-merge check; capacity check after an await

## Evidence

## Comments
