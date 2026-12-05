# 09: Explain any outcome

**What to build:** Structured logs and a status view explain every run without exposing secrets.

**Blocked by:** 08

**Status:** done (merged bbbfb33). Open: doctor output for orphans, worktrees and containment not asserted. (audit 2026-12-05)

- [x] JSONL events carry run id, sequence, wall and monotonic time, and state transitions with reasons
- [x] every terminal state can be explained from logs alone by a test that reads only logs
- [x] counters: requests, tokens, cost, retries, reminders, challenges, repairs, denials, deadline fires, check time
- [x] canary secrets planted in env, files, tool output and errors never appear in our logs
- [x] logs are 0600, size-bounded and rotated; a full disk or log failure does not kill a run, but a journal failure refuses new work (no test found for a journal failure refusing new work)
- [ ] `/subagents` and `doctor` report runs, orphans, worktrees and containment (open: doctor output not asserted for orphans, worktrees or containment)

## Evidence

## Comments

Decided by the user on 2026-11-24 (round 3):

- When space runs out, counters may be dropped first, never a run's final record. Expired history and gaps are marked.
- On a full disk the gap is reported, and the journal stays the truth.
