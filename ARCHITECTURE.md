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

## Children and pi's own compaction
We do not change pi's compaction threshold. pi still compacts long runs by itself, so the child's assignment lives in the **system prompt**. Measured with a fake model: in the user prompt its exact text was gone after compaction; in the system prompt it remained. Evidence: `docs/evidence/compaction/` (those probes set a threshold only to force a compaction). Scope, check and limits are enforced by the supervisor and never depend on the model's memory.

## Scale limits
Default capacity 4 per supervisor; one supervisor per state directory. Raising either needs ticket 10's measurements.
