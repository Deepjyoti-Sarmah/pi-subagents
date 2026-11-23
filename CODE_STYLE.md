# Code style
Items marked **[checked]** are enforced by `npm run rules`. The rest are judged in review.

## Types, end to end
- **[checked]** No `any`, written or leaked (`JSON.parse`, untyped callbacks). Unknown data is `unknown` until a schema parses it.
- **[checked]** No type assertions (`x as T`), except `as const`. No non-null `!`. No `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`.
- A value has one type from the boundary to its last use. Types derive from the schema (`Static<typeof Schema>`); never write the same shape twice.
- Parse at every boundary, once, then trust the type inside: tool arguments, child RPC events, journal and log lines read back, check output, configuration, environment.
- Schemas are strict: unknown keys are rejected for data we own (`additionalProperties: false`). For pi's events, validate the fields we use and ignore the rest, so a pi update does not break us.
- IDs are branded types (`RunId`, not `string`). Expected failures are returned as tagged unions; exceptions mean a bug or an I/O fault.
- Schema library: **TypeBox**, which pi already ships and uses for tools. No Zod: it would be a second source of truth and a new production dependency.

## Dependencies
- **[checked]** No entry in `dependencies`. Runtime imports: `node:*`, pi's packages and `typebox`, all provided by pi.
- Development: `typescript`, `@types/node`, `typebox` (the version pi ships), exact versions only.

## State machines
- Every lifecycle (run, delivery, integration) is one transition function: `(state, event) -> { state, effects }`. It is pure: no I/O, clock or randomness.
- State is a discriminated union in which impossible combinations cannot be written. No boolean flags beside a state.
- **[checked]** Every switch over a union handles every member; adding a state fails the build until each place handles it.
- Terminal states accept no transition. An illegal event is recorded and refused, never silently ignored.

## Modules
- Deep modules: small interface, much behind it. Apply the deletion test before adding one.
- **[checked]** Imports follow the directions in `ARCHITECTURE.md`; no cycles; nothing reaches into another module's internals.
- A feature is added or removed by adding or removing its module and one line where modules are wired together.
- Pass only what is used: a function needing a clock takes a clock, not the supervisor. No shared options bag, no global mutable state.

## Readability
- A function name says what it does and includes its effect (`restoreProtectedFiles`, not `process`). A name containing "and" usually means two functions.
- One level of abstraction per function; early returns over nesting. Comments give reasons and measured facts, not restatements.
- No speculative options, hooks or parameters.

## Truth in code
- A name, comment, log line, status or document may not claim more than was checked. `done` only after a check passed.
- A number in a document names the command or ledger entry that produced it.
