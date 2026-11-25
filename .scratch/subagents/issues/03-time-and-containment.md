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
- [ ] if containment is unavailable, spawn refuses unless explicitly allowed, and records that
- [ ] when pi compacts a child, the run continues and the assignment stays verbatim; a failed compaction ends with a reason
- [ ] mutants: assignment in the user prompt; one shared deadline; no suspend handling; kill only the direct child

## Evidence

## Comments
