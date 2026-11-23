# Architecture
Dependencies point down only. **[checked]** by `npm run rules`.

| Layer | Directory | Responsibility | May import |
|---|---|---|---|
| entry | `src/extension.ts`, `src/supervisor.ts` | wiring only | everything below |
| features | `src/features/<name>/` | one removable policy each: deadlines, loops, scope, checks, delivery | `core`, `ports`, `schema` |
| adapters | `src/adapters/<name>/` | pi process, filesystem journal, containment, git | `core`, `ports`, `schema` |
| core | `src/core/` | pure state machine and decisions | `schema` |
| ports | `src/ports/` | narrow interfaces adapters implement | `schema` |
| schema | `src/schema/` | TypeBox schemas and derived types | nothing of ours |
| child | `src/child/` | extension loaded inside the child | `schema` |

Features do not import features; adapters do not import adapters. That is what makes one removable without touching another.
`core` uses no I/O, clock, randomness or process API.

## Data flow
external bytes -> schema parse -> event -> pure transition -> effects -> journal (durable) -> announce. Announcing before the journal write is a defect (I1).

## Append-only journal
One writer, the supervisor. Children have no path to it: it is outside their root, and their file tools and sandbox refuse it. Each record carries a sequence, the previous record's hash and its own hash. A broken chain stops new work and is reported; it is never repaired silently.

## Compaction at 150k tokens
- Threshold: `min(150000, contextWindow - 16384)`, set as `reserveTokens = max(16384, contextWindow - 150000)` in pi's per-model override. One fixed number cannot work: the windows are 272K and 500K.
- Do not use `ctx.compact()` for this: it aborts the running agent first.
- The child's assignment lives in the **system prompt**. Measured: in the user prompt, its exact text is gone after compaction; in the system prompt it remains. Scope, check and limits are enforced by the supervisor and never depend on the model's memory.
- Compaction emits liveness, not progress; loop history lives in the supervisor and survives it. A failed compaction is a recorded reason, not a hang.
- Evidence: `docs/evidence/compaction/`. Fake model with injected token counts: no compaction at 149k, compaction at 151k, for 272K and 500K windows. Not yet tested on a real model.
- The trigger is checked between turns, so one huge tool result can overshoot 150k before compaction runs.

## Scale limits
Default capacity 4 per supervisor; one supervisor per state directory. Raising either needs ticket 10's measurements.
