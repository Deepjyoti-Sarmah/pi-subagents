# Spec: supervised subagents for pi
Status: ready-for-agent

## Problem Statement
I want to delegate work from pi and trust the outcome: children must use tools, finish, survive latency, crashes and hangs, not repeat or fake work, and not harm my machine or each other.

## First principles
1. A model's statement is a claim. Only something the model cannot control is evidence.
2. Anything remote can be slow, absent, duplicated or wrong. So every wait has a deadline and every result is validated.
3. Any process can die at any instruction. So facts are durable before they are acted on, and recovery never guesses.
4. A side effect cannot be assumed safe to repeat. So nothing is re-run automatically after a crash.
5. Two writers without exclusion will lose data silently (measured: one edit lost, zero errors).
6. Least authority: a child gets only what its assignment needs, enforced outside the model.
7. An unmeasured performance claim is a guess.

## Questions answered
| Question | Mechanism | Ticket |
|---|---|---|
| Long tasks | async runs; liveness and progress tracked separately; soft budget then forced finish | 02, 03 |
| Stops midway | reminders, blocked challenges, parent check, bounded repairs | 02 |
| Latency, slow model | separate first-response, idle, tool and wall deadlines; provider error classes | 03 |
| Wrong response | schema on finish; check on a frozen copy; bounded repairs; `unverified` | 01, 02 |
| PC hangs, sleeps, dies | clock-jump detection; journal; startup reconciliation; no automatic re-run | 03, 04 |
| Same work twice | assignment fingerprint; repeat and cycle detection on tool calls | 05 |
| Cheating | supervisor-owned check; pristine protected files; scope diff; minimum test count; hidden checks | 06 |
| Multi-agent | worktree per writer; capacity; leases; one serial integrator; check after every merge | 07 |
| Multi-response | one batched delivery when idle; stable result ids; three automatic turns | 08 |
| Security | allowlist, path guard, sandbox, env allowlist, untrusted-result framing, redaction | 06, 09 |
| Performance | measured budgets with profiler evidence | 10 |

## Seams (tests live only here)
- **S1 Supervisor interface** driving the real pi binary with a fake model provider and an injectable clock. Catches lifecycle, safety and recovery faults. Misses: real model behaviour.
- **S2 pi extension**: a real parent pi in RPC mode loading the extension, fake provider for parent and child. Catches tool wiring and delivery. Misses: TUI rendering.

## Interface (decision, from the prototype)
```ts
createSupervisor(options): Promise<Supervisor>
supervisor.spawn(assignment): Promise<{ id: RunId; reused: boolean }>   // returns before work completes
supervisor.wait(ids, { signal?, timeoutMs? }): Promise<RunSnapshot[]>
supervisor.check(id): RunSnapshot        // never blocks
supervisor.cancel(ids): Promise<RunSnapshot[]>
supervisor.list(): RunSnapshot[]
supervisor.subscribe(listener): () => void
supervisor.close(): Promise<void>
```

## Invariants
- I1 Each run gets exactly one terminal state, durable before anyone is told.
- I2 `done` implies a supervisor-run check passed on a frozen copy of exactly the reported tree.
- I3 No child process, or descendant of one, outlives its run or the supervisor.
- I4 A child cannot read or write outside its root, or change files outside its scope, without the run being refused `done`.
- I5 Nothing is re-executed after a crash unless the caller asks.
- I6 A result enters the parent's context at most once per live session; after a crash, duplicates carry the same id and are recognisable.
- I7 A verifier fault is never reported as a child failure.
- I9 The assignment text is present verbatim in every model request in which a child acts, before and after compaction. Compaction summary requests do not carry it.
- I8 Secrets never appear in logs, journal or results through our own writes.

## User Stories
1. As a user, I want to keep working while children run, so that delegation never blocks me.
2. As a user, I want `done` to mean a check passed, so that I need not re-verify.
3. As a user, I want `unverified` shown distinctly, so that a missing check is never mistaken for success.
4. As a user, I want a stalled child ended with a reason, so that nothing hangs silently.
5. As a user, I want a slow but working child left alone, so that long work can finish.
6. As a user, I want laptop sleep not to kill runs as "timed out", so that I can close the lid.
7. As a user, I want to see what was running after a crash and choose to resume, so that nothing repeats unasked.
8. As a user, I want the same assignment not started twice, so that I do not pay or write twice.
9. As a user, I want a looping child warned and then stopped, so that it does not burn budget.
10. As a user, I want a child unable to edit the tests that judge it, so that passing means something.
11. As a user, I want writers isolated and merged one at a time with a check after each, so that clean merges cannot break the build unseen.
12. As a user, I want results batched, so that three finishes cost one turn.
13. As a user, I want Ctrl+C or cancel to stop everything, so that no orphan remains.
14. As a user, I want structured logs and a status view, so that I can explain any outcome.
15. As a maintainer, I want every safety rule mutation-tested, so that a green suite means something.

## Implementation Decisions
- Child: `pi --mode rpc`, `--no-extensions` plus our child extension, explicit tool allowlist, no MCP, no skills, no context files unless asked.
- Containment: `systemd-run --user --scope` or a bwrap PID namespace. Process-group kill is measured NOT to work, because pi's bash makes its own group.
- Parent stdin is the liveness pipe: children exit on EOF (measured under 1 s).
- Defaults: capacity 4, depth 1, reminders 3, repairs 2, challenges 2, repeat thresholds 3/5/8.
- Acceptance runs on `blocked` too: a child may be wrong in either direction (measured).
- pi's compaction threshold is left alone; the assignment lives in the child system prompt so compaction cannot drop it (measured).
- Grading is serialised. Concurrency broke the prototype's grader.
- Exit code 0 from pi JSON mode does not mean success (measured on a 401): use `stopReason`.

## Testing Decisions
Behaviour only, at S1/S2, expected values independent of the code. Each ticket lists fault injections and mutants. Prior art: `prototype/det.mjs`, `prototype/probe.mjs`.

## References
- oh-my-pi `e4fe878`: `task/executor.ts` yield ladder, request budgets, abort reasons; delivery and shape only, no correctness check found.
- DeepSeek harness `4b399c3`: `guard/repeat-tool-reminder` (advisory at 3/5/8, canonical arguments); `guard/timeout-policy` (a deadline replaces the result only when its own timer fired); `llm/retry-policy` (empty response is retryable; 5 retries, 500 ms-10 s, jitter); persistence notes (torn tail never returned; interrupted turns closed on resume; kernel lock preferred over TTL leases); end-turn guidance (sleep calls 0/300 with the sentence, 29/300 without).
- pi-interactive-subagents `c3e8b53`: resume replays the original restricted loadout.
- ad-value-agent ledger: shared-resource incidents; 26 of 191 merges conflict textually.

## Out of Scope
TUI polish, remote children, nested subagents, other harness backends, Windows and macOS containment.

## Known limits (state them, do not hide them)
No check is stronger than its author. The child process must hold provider credentials, so the path guard is a tool-level control, not an OS boundary, for pi's own process. A PC crash loses work since the last durable write. Cheating can be made hard and visible, not impossible.
