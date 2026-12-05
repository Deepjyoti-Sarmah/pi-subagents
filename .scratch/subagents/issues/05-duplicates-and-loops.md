# 05: The same work twice

**What to build:** Duplicate assignments are recognised and loops are broken.

**Blocked by:** 02

**Status:** done (merged d1fd4b6; fix 6c3bccd). Mutants not run. (audit 2026-12-05)

- [x] identical live assignment returns the same id with reused=true, including two concurrent spawns
- [x] a finished assignment is reused only when the tree, check and limits are unchanged; `force` overrides; failures are never reused as results (no test found for `force`)
- [x] identical (tool, canonical args, result) repeats warn at 3 and 5 and stop at 8; key order does not matter
- [x] a changing result (polling) is progress, not a loop
- [x] an A-B-A-B cycle is detected; legitimate re-reading after an edit is not flagged (no test found for re-reading after an edit)
- [x] liveness without progress is reported in the snapshot
- [ ] mutants: fingerprint ignores the tree; ignore results; exact-repeat only (open: no mutant run recorded)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- `force` is a spawn option, so it is not part of the assignment's identity.
- Results are reused only within one supervisor and its state directory.
