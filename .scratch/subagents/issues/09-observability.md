# 09: Explain any outcome

**What to build:** Structured logs and a status view explain every run without exposing secrets.

**Blocked by:** 08

**Status:** ready-for-agent

- [ ] JSONL events carry run id, sequence, wall and monotonic time, and state transitions with reasons
- [ ] every terminal state can be explained from logs alone by a test that reads only logs
- [ ] counters: requests, tokens, cost, retries, reminders, challenges, repairs, denials, deadline fires, check time
- [ ] canary secrets planted in env, files, tool output and errors never appear in our logs
- [ ] logs are 0600, size-bounded and rotated; a full disk or log failure does not kill a run, but a journal failure refuses new work
- [ ] `/subagents` and `doctor` report runs, orphans, worktrees and containment

## Evidence

## Comments

Decided by the user on 2026-11-24 (round 3):

- When space runs out, counters may be dropped first, never a run's final record. Expired history and gaps are marked.
- On a full disk the gap is reported, and the journal stays the truth.
