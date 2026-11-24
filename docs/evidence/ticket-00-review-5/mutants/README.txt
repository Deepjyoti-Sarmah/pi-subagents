results-ledger.jsonl and results-rules.jsonl ran on snapshots of tools/ and test/ of commit 310260e (each snapshot was compared with that commit by diff -r and was the same).
The commit after it changes one comment in tools/ledger/tree.ts and nothing else under tools/ or test/; the mutants did not run on that commit. Line numbers are those of 310260e.
The mutant commits named by later batches are in their file names.
operators.mjs writes the AST mutants, build.py collects all of them (history, round 5, the reviewer's visible ones, operators) and drops doubles, run.py runs them; stale.txt lists what could not be applied.
