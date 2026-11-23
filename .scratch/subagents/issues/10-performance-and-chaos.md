# 10: Measured performance and chaos

**What to build:** Evidence for speed, memory and robustness, using a profiler and a debugger.

**Blocked by:** 07, 09

**Status:** ready-for-agent

- [ ] baseline recorded before any optimisation; CPU and heap profiles saved as summaries in docs/evidence
- [ ] budgets: supervisor CPU per 1000 child events, parent event-loop delay p99, RSS per run, spawn latency, no growth over 100 runs
- [ ] a seeded chaos run (latency, 429/500, cut streams, kills, hangs, disk errors) of 200 runs: all invariants hold, and the seed reproduces
- [ ] any failure found is debugged with the diagnosing-bugs skill, and gains a regression test
- [ ] optimise only what the profile shows, with before/after numbers

## Evidence

## Comments
