# Ticket 10 performance evidence

The profile summary records an exploratory profiled 200-run baseline. Its underlying JSON includes per-run load and MemAvailable samples, but lock ownership is not recorded. Treat it as profile context only; do not use its CPU, RSS or latency values as budgets.

The sandbox used for Run 2 rejects loopback binds with `EPERM`, and the unprofiled `chaos-seed-10.json` is empty. The coordinator must rerun the unprofiled provider-backed harness while holding the heavy-run lock and after checking both resource gates. The command is in `REPORT.md`.

After that run, add proposed budgets with those measured numbers, then add one shared budget-limits file and tests that read every limit from it. The owner approves the proposed limits after review.
