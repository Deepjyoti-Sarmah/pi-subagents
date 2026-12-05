# 17: Limit live child runs (batching)

**What to build:** spawns past a limit wait in a queue and start as slots free, so many spawns no longer exhaust RAM (an owner report: 20 children used 95% of 16 GB and the whole laptop lagged).

**Blocked by:** none. It touches the supervisor's spawn path, so it starts after ticket 15's tmux branch merges.

**Status:** done (merged 9045acb; review fixes 4e44171). (audit 2026-12-05)

## Decisions (owner, 2026-12-03)

1. **Memory-aware limit.**
   - `limits: { maxLive, memoryFloor }` in the supervisor options and the pi settings.
   - `maxLive` defaults from total RAM: about one per 1.5 GB, at least 1, at most 8. That gives 8 on a 16 GB laptop; measure a child's real RSS before fixing the number.
   - A child starts only while live runs are below `maxLive` and free memory (MemAvailable) is above `memoryFloor` (default 15%).
   - The memory reading comes through a port so tests can supply it. That is the clock-like seam; how to feed it in tests must follow TESTING.md.
2. **Queue in order.**
   - A spawn past the limit is accepted and journalled as `queued`, and its position is visible to the parent.
   - It starts in order when a slot frees.
   - `cancel` removes it from the queue with the ending `cancelled`.
   - A supervisor restart restores the queue from the journal.
   - Amended (owner decision 2026-12-04): a run still queued at a restart is not started. It ends `failed` with the reason "the supervisor restarted while this run was queued; spawn it again", because the journal holds only the redacted assignment and starting from it could run altered text.
3. **The deadline starts when the run starts.** Queue time does not count. An optional `queueTimeout` cancels a run that waits too long; its ending reason says so.

## Measurement (2026-12-03)

One child under the supervisor with bwrap, no model calls, five samples one second apart while the run was held (VmRSS and VmHWM from /proc, summed over the bwrap wrapper and the child). Machine: 16 GB (MemTotal 16047084 kB), Node 24.14.0, pi 1.6.0.

| child | steady RSS | peak (VmHWM) |
|---|---|---|
| fakePi script (`test/support/fake-pi.ts`) | 48.6 MB (bwrap 2.4 + node 46.2) | 48.6 MB |
| real pi, fake provider holding the first request | 167.0 MB (bwrap 2.4 + pi 164.6) | 167.1 MB |

All five samples were within 20 kB of each other; peak equalled steady, since no request finished.

What this does not cover: a real model's context, tool subprocesses (`npm test`, compilers) and long sessions. The owner's report (20 children, 95% of 16 GB, about 0.75 GB each) is the only figure for that load. An idle child is about 4.5 times lighter than that figure, and 1.5 GB is about twice it.

**Chosen default:** `maxLive = clamp(floor(totalRAM / 1.5 GiB), 1, 8)`, which is 8 on this 16 GB machine (10 before the cap). Unchanged from the spec: the measurement does not argue for a different number. Under real load the 15% `memoryFloor` is what protects the machine, not `maxLive`.

## Open questions

Answered from S1 (2026-12-03), as proposed:

- **A queued run reports `state: "queued"` and `queuePosition` (1 is next to start).** `check`, `list` and `subscribe` show it; `wait` keeps waiting, since a queued run has not ended; `cancel` ends it. S1's `RunSnapshot.state` is a closed union that callers switch on (the extension's `terminal()` and the pane feature's `closesViewer`), so reporting `starting` instead would hide the queue and leave the position with no state to belong to. `queued` is added to the union and to both switches as not ended. The position leaves the snapshot when the run starts.
- **The pane cap counts only live runs.** A viewer opens when the run starts, not when it is accepted: a queued run has no child and no events to watch, and opening at acceptance would let queued runs fill the cap and leave live runs headless.

## Tasks

- [x] measure the real RSS of one child (no model calls: a fakePi child) to set the default
- [x] S1 tests: limit honored, ordering, cancel while queued, deadline from start, queue timeout, memory floor holds starts, restart fails a queued run (amended 2026-12-04)
- [x] implementation in features/runs (scheduler) and the supervisor
- [x] `npm run verify` green apart from the known hard-link failures (2026-12-05: 1226 pass; fails are the 4 hard-link tests plus a journal test that queued under the memory floor when the host was low on memory (passes 3/3 alone))
