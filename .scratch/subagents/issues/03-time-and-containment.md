# 03: Slow, hung, sleeping and runaway children

**What to build:** Every wait has its own deadline with its own reason, and killing a run kills everything it started.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] distinct reasons for first-response, idle, tool and wall deadlines
- [ ] a slow child that keeps streaming is not killed by the idle deadline; a long tool call is not idle
- [ ] a clock jump (suspend) extends deadlines instead of firing them, and is recorded
- [ ] cancel settles as `cancelled` exactly once, even when racing a finish or a deadline
- [ ] killing a run leaves no descendant, including a bash grandchild (process-group kill is known to fail)
- [ ] SIGKILL of the supervisor leaves no child or descendant
- [ ] filesystem containment: a check sees the live root and the real git directories read-only or not at all. Proved against each way back that a copy alone leaves open: the root's absolute path; hooksPath, include.path and alternates; symlinks inside `.git` that leave the root; absolute core.worktree in `.git/modules/*`; bare repositories; links and directories outside that lead back
- [ ] if containment is unavailable, spawn refuses unless explicitly allowed, and records that
- [ ] compaction starts above min(150000, window - 16384) for 128K, 272K and 500K windows, and not below; the run continues; the assignment stays verbatim; a failed compaction ends with a reason; a model change mid-run keeps the threshold correct
- [ ] mutants: fixed reserveTokens; assignment in the user prompt; one shared deadline; no suspend handling; kill only the direct child

## Evidence

## Comments
