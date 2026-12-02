# 17: Limit live child runs (batching)

**What to build:** spawns past a limit wait in a queue and start as slots free, so many spawns no longer exhaust RAM (an owner report: 20 children used 95% of 16 GB and the whole laptop lagged).

**Blocked by:** none. It touches the supervisor's spawn path, so it starts after ticket 15's tmux branch merges.

**Status:** spec agreed (owner, 2026-12-03); no code yet.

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
3. **The deadline starts when the run starts.** Queue time does not count. An optional `queueTimeout` cancels a run that waits too long; its ending reason says so.

## Open questions

- What does a queued run report through the existing status and wait tools? Check S1.
- Does the ticket 15 pane cap count queued runs? Proposed: no, only live ones.

## Tasks

- [ ] measure the real RSS of one child (no model calls: a fakePi child) to set the default
- [ ] S1 tests: limit honored, ordering, cancel while queued, deadline from start, queue timeout, memory floor holds starts, restart restores the queue
- [ ] implementation in features/runs (scheduler) and the supervisor
- [ ] `npm run verify` green apart from the known hard-link failures
