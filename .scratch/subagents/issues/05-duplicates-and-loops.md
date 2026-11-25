# 05: The same work twice

**What to build:** Duplicate assignments are recognised and loops are broken.

**Blocked by:** 02

**Status:** ready-for-agent

- [ ] identical live assignment returns the same id with reused=true, including two concurrent spawns
- [ ] a finished assignment is reused only when the tree, check and limits are unchanged; `force` overrides; failures are never reused as results
- [ ] identical (tool, canonical args, result) repeats warn at 3 and 5 and stop at 8; key order does not matter
- [ ] a changing result (polling) is progress, not a loop
- [ ] an A-B-A-B cycle is detected; legitimate re-reading after an edit is not flagged
- [ ] liveness without progress is reported in the snapshot
- [ ] mutants: fingerprint ignores the tree; ignore results; exact-repeat only

## Evidence

## Comments

Decided by the user on 2026-11-24:

- `force` is a spawn option, so it is not part of the assignment's identity.
- Results are reused only within one supervisor and its state directory.
