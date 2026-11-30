# Ticket 10 performance evidence

The coordinator must run the provider-backed harness from the ticket worktree while holding the heavy-run lock and after checking both resource gates. The sandbox used for Run 2 rejects loopback binds with `EPERM`, so this directory contains no measured profiles or performance numbers yet.

`tools/performance-chaos.ts` prints one JSON record containing the seed, scenario counts, per-run terminal states, spawn latency, supervisor CPU time, RSS, provider event count, and parent event-loop delay p99. The `--plan-only` path does not bind a socket.

Once the baseline run completes, retain the raw `.cpuprofile` and `.heapprofile` files here and add concise profile summaries and the measured budgets here. The user approves proposed budget limits after seeing those numbers. Budget tests must read all limits from one shared file.
