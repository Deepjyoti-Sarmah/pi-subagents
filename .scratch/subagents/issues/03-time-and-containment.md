# 03: Slow, hung, sleeping and runaway children

**What to build:** Every wait has its own deadline with its own reason, and killing a run kills everything it started.

**Blocked by:** 02

**Status:** done (merged 4d981fc). Mutants run 2026-12-05: all caught (ledger 1459-1465).

- [x] distinct reasons for first-response, idle, tool and wall deadlines
- [x] a slow child that keeps streaming is not killed by the idle deadline; a long tool call is not idle
- [x] a clock jump (suspend) extends deadlines instead of firing them, and is recorded
- [x] cancel settles as `cancelled` exactly once, even when racing a finish or a deadline
- [x] killing a run leaves no descendant, including a bash grandchild (process-group kill is known to fail)
- [x] SIGKILL of the supervisor leaves no child or descendant
- [x] filesystem containment: a check sees the live root and the real git directories read-only or not at all. Proved against each way back that a copy alone leaves open: the root's absolute path; hooksPath, include.path and alternates; symlinks inside `.git` that leave the root; absolute core.worktree in `.git/modules/*`; bare repositories; links and directories outside that lead back
- [x] if containment is unavailable, spawn refuses unless explicitly allowed, and records that
- [x] when pi compacts a child, the run continues and the assignment stays verbatim; a failed compaction ends with a reason
- [x] mutants: assignment in the user prompt; one shared deadline; no suspend handling; kill only the direct child (ledger 1459 private-assignment, 1460 and 1461 deadlines, 1462 pi without its pid namespace caught by endings and child-process; the check-command group kill survived, so a new uncontained-check test in check-process kills it: mutant 1463, red 1465, green 1464)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- Containment is bwrap with `--unshare-pid` and `--die-with-parent`; spawn refuses without it unless explicitly allowed. A systemd scope may only add memory and process limits: in a single probe with `sleep` children, SIGKILL of the parent left 2 of 2 processes under a scope and 0 of 2 under bwrap with both options. Not evidence for this ticket's criteria.
- Configurable default limits: first response 120 s, idle 180 s, one tool call 15 min, total 30 min. The first three are judgement, not measurements.
- Time asleep does not count towards the total limit; each sleep is recorded.
