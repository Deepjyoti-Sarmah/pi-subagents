# 10: Measured performance and chaos

**What to build:** Evidence for speed, memory and robustness, using a profiler and a debugger.

**Blocked by:** 07, 09

**Status:** done (merged 5a07c03); budgets approved, no optimisation needed. (audit 2026-12-05)

- [x] baseline recorded before any optimisation; CPU and heap profiles saved as summaries in docs/evidence
- [x] budgets: supervisor CPU per 1000 child events, parent event-loop delay p99, RSS per run, spawn latency, no growth over 100 runs
- [x] a seeded chaos run (latency, 429/500, cut streams, kills, hangs, disk errors) of 200 runs: all invariants hold, and the seed reproduces
- [x] any failure found is debugged with the diagnosing-bugs skill, and gains a regression test (no failure found)
- [x] optimise only what the profile shows, with before/after numbers (no optimisation needed; the overhead appears only when profiling)

## Evidence

## Comments

Decided by the user on 2026-11-24 (round 3):

- Measure after 07 and 09, then the user approves the limits.
- Disk-full and out-of-memory cases use injected faults, never real ones on this machine. Real out-of-memory behaviour stays unproved, and the evidence must say so.
