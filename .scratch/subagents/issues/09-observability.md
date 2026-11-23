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
