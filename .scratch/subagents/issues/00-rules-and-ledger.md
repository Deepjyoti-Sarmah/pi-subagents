# 00: Enforced rules and the evidence ledger

**What to build:** Style, architecture and test rules checked by a program, and an append-only ledger that runs commands itself.

**Blocked by:** None

**Status:** ready-for-review

- [x] every rule marked [checked] rejects a violating project and accepts a valid one
- [x] the ledger refuses false red, green and mutant claims, and detects alteration, removal, reordering, splicing and lost writes
- [x] every refusal test demands a refusal, not merely a crash
- [x] the checker and ledger pass their own rules

## Evidence
Raw output in `docs/evidence/ledger`, `docs/evidence/rules`. First mutation pass left survivors (ledger 5 of 15, rules 4 of 26); one ledger check was redundant and removed, the others got tests and were then caught. The first ledger mutation pass was printed to a terminal log and is not saved here.

## Comments
Tests were written in two batches before the implementation, not one slice at a time. This ticket predates the ledger, so its evidence is saved output, not ledger entries.

Correction: commit 33e04ce said every surviving rules mutant was then caught. That was false: `any keyword` survived a second time (mutants-2.txt). Its test was replaced and it is caught in mutants-3.txt.
