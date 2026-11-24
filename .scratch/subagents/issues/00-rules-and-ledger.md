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
Review of 7b43d35 rejected it. The fixes are test-first, but tests were written in batches, and their evidence is saved raw output in `docs/evidence/ticket-00-fixes`, not ledger entries: `*-red.txt` are the new tests against the tools of c570eeb, `*-green.txt` the same tests against the fixed tools, `verify-shared-copy.txt` the new reader on a copy of the shared ledger, `mutants-1.txt` and `mutants.txt` the mutation runs. The first run caught 144 of 169. Of its 25 survivors some had only been run against the wrong test file; the others got tests (written after the code, so those cases check the fix rather than drove it), and three redundant checks were removed. One survivor exposed a fault: `import { type T }` was treated as type-only, but Node still loads the module. The final run caught 164 of 165; the survivor, `version` left out of the hash, is equivalent because the schema fixes its value. `ledger-red.txt` predates two lines later added to "a mutant needs an earlier green". One existing test changed: the gate now requires a committed tree, so "the gate needs a red, then a green of the same command on changed code" commits before its green.

After the second round the gate always needs an independent approval of the gated tree, and the rules tool refuses a directory that is not a project. Evidence is in `docs/evidence/ticket-00-approval`. The first mutation run (`mutants-1.txt`) caught 42 of 43; the survivor was a check that a later one repeated; the later one no longer does, and `mutants.txt` repeats the review mutants on the final code. Existing gate tests now record an approval first, so their refusals keep their own cause; the tests of changed test files check the printed report, because every gate now needs the approval.

The second independent review, of a000905, asked for changes. Its fixes were made one numbered step at a time: `docs/evidence/ticket-00-review-2` holds the raw red and green output of each numbered step, and the probe of TypeScript's own directive scanner. The tests for the mutants that the review saw survive pass at once on correct code, so their red is the mutation run in `mutants-1.txt` and `mutants.txt`, not a red file. In the second round three existing refusal assertions were replaced by a match of the output, which does not demand a refusal; they, and two later ones written the same way, now demand both. Equivalent mutants are named in `mutants-notes.txt`.

The third independent review, of 83e6de9, asked for changes: a sparse checkout hid files from the tree, and `#private` names were refused. The raw red and green output of each step is in `docs/evidence/ticket-00-review-3`. Looking for the same kind of hole found more, now closed: `core.worktree` elsewhere, `core.ignoreCase`, replace refs, and every attribute or setting that stores other bytes than the disk holds. No earlier assertion was removed or loosened. `07-mutant-cases-red.txt` is a run against the two mutants the review named, because correct code passes those cases at once. The tests of SHA-256 repositories and of any before a spread also passed at once.

Tests were written in two batches before the implementation, not one slice at a time. This ticket predates the ledger, so its evidence is saved output, not ledger entries.

Correction: commit 33e04ce said every surviving rules mutant was then caught. That was false: `any keyword` survived a second time (mutants-2.txt). Its test was replaced and it is caught in mutants-3.txt.
