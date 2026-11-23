# 08: Use it from pi

**What to build:** The parent model can spawn, wait, check, cancel and list, and gets results once, batched, when idle.

**Blocked by:** 05, 06

**Status:** ready-for-agent

- [ ] five tools work in a real parent pi; spawn returns immediately
- [ ] three finishes while busy cause one extra turn containing three results; none arrive mid-task
- [ ] a result collected by wait is not delivered again; stable ids survive reload
- [ ] at most three automatic turns, reset by a user message, then a notification only
- [ ] named checks from user config by default; custom checks are labelled custom; project config applies only when trusted
- [ ] spawn guidance tells the model to end its turn instead of sleeping or polling
- [ ] session shutdown cancels children; child usage is added to the parent's totals where pi allows it
- [ ] mutants: per-result delivery; redeliver after wait; no turn cap

## Evidence

## Comments
