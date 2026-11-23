# Glossary
- **Parent**: the pi session the user talks to. **Child**: one pi RPC process working on one assignment.
- **Supervisor**: the module in the parent that owns children, their state and their evidence.
- **Assignment**: agent type + task + root + scope + check + limits. **Run**: one execution of an assignment, with an id.
- **Claim**: what a child says through `finish`. A claim is never evidence. **Verdict**: what the supervisor concludes.
- **Check**: the command the supervisor runs itself to judge the work. *named* (configured by the user) or *custom* (supplied by the parent model, and labelled so).
- **Terminal state**, exactly one per run: `done` (a check passed) | `unverified` (no check, or the check could not complete) | `blocked` | `failed` | `cancelled` | `timed_out` | `crashed` (child died) | `interrupted` (the supervisor or PC died).
- **Journal**: append-only fsynced record of run facts; the source of truth after a crash.
- **Scope**: the paths a child may change. **Lease**: exclusive ownership of a resource by one run. **Delivery**: putting a result into the parent's context once.
- **Progress**: a tool call whose (tool, arguments, result) is new to this run. Streaming tokens is liveness, not progress.
