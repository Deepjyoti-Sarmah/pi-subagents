results-ledger.jsonl and results-rules.jsonl ran on snapshots of tools/ and test/ of commit 310260e (each snapshot was compared with that commit by diff -r and was the same).
The commit after it changes one comment in tools/ledger/tree.ts and nothing else under tools/ or test/; the mutants did not run on that commit. Line numbers are those of 310260e.
Later batches name their commit: results-rules-23a723a.jsonl (all of leaks.ts and tests.ts, and the other rules survivors and crashes), results-rules-de2456c.jsonl (all of project.ts, f5decd and 011638), with stale-23a723a.txt and stale-de2456c.txt. A mutant of a file that a later commit changed ran again on it.
survivors.txt says what was done about each survivor and crash.
operators.mjs writes the AST mutants, build.py collects all of them (history, round 5, the reviewer's visible ones, operators) and drops doubles, run.py runs them; stale.txt lists what could not be applied.
