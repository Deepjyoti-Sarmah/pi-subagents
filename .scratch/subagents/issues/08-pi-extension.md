# 08: Use it from pi

**What to build:** The parent model can spawn, wait, check, cancel and list, and gets results once, batched, when idle.

**Blocked by:** 05, 06

**Status:** done (merged 91d13f5; fix 4d7175c). Mutants run on branch t08-09, 2026-12-05: all three killed.

- [x] five tools work in a real parent pi; spawn returns immediately
- [x] three finishes while busy cause one extra turn containing three results; none arrive mid-task
- [x] a result collected by wait is not delivered again; stable ids survive reload
- [x] at most three automatic turns, reset by a user message, then a notification only
- [x] named checks from user config by default; custom checks are labelled custom; project config applies only when trusted (no test found for the custom label)
- [x] spawn guidance tells the model to end its turn instead of sleeping or polling
- [x] session shutdown cancels children; child usage is added to the parent's totals where pi allows it
- [x] mutants: per-result delivery (killed, 1450); redeliver after wait (killed, 1452); no turn cap (killed, 1451)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- Each pi session has its own state directory and lock. Capacity (4) and reuse are therefore per session: two sessions can run 8 children.
- A forked session starts with no inherited runs.
- If delivery is uncertain after a crash, the result is sent again with the same id and a duplicate marker.
- Child usage counts in pi's totals only through a tool result; otherwise it is stated that it was not counted.

From pi 1.6.0's docs/extensions.md: an aborted run skips `agent_before_settle`, so results must stay pending; persistence at that boundary is not transactional.
