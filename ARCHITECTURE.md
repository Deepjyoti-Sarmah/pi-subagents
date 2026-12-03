# Architecture
Dependencies point down only. **[checked]** by `npm run rules`: the table below, sibling modules, pi and node imports, and purity.

| Layer | Directory | Responsibility | May import |
|---|---|---|---|
| entry | `src/extension.ts`, `src/supervisor.ts`, `src/viewer.ts` | wiring only | `features`, `adapters`, `core`, `ports`, `schema`; not `child` |
| features | `src/features/<name>/` | one removable policy each: deadlines, loops, scope, checks, delivery | `core`, `ports`, `schema` |
| adapters | `src/adapters/<name>/` | pi process, filesystem journal, containment, git | `core`, `ports`, `schema` |
| core | `src/core/` | pure state machine and decisions | `schema` |
| ports | `src/ports/` | narrow interfaces adapters implement | `schema` |
| schema | `src/schema/` | TypeBox schemas and derived types | nothing of ours |
| child | `src/child/` | extension loaded inside the child | `schema` |

Features do not import features; adapters do not import adapters. That is what makes one removable without touching another.
Within one layer a directory may import itself (`core` from `core`).
pi's packages are imported only by `src/extension.ts` and `src/child/`, and only if they resolve. An adapter that needs pi is handed it.
`core`, `ports` and `schema` use no I/O, clock, randomness or process API: no `node:` import, and only the globals listed in `tools/rules/purity.ts`. `declare const brand: unique symbol` is allowed for branded types, and `[brand]` as the name of a member that makes nothing at run time (in an interface or a type, or `abstract` or `declare` in a class); using `brand` as a value is not. A property called `constructor`, by name or by a key whose type is that text, is refused. Not checked: names assembled at run time (`x["con" + "structor"]`) and methods of values that depend on the machine (`localeCompare`, `toLocaleString`, `error.stack`); review judges those.
Source is `.ts` under `src`, `test` or `tools`. Any other code file (`.js`, `.tsx` and the like, `.node`, `.wasm`, and a file without an extension under `src`, `test` or `tools`) and any symlink is refused, hidden or not, outside `docs`, `prototype`, `node_modules` and dot directories that are not under `src`, `test` or `tools`. Other extensions are not looked at: Node's `import` refuses them as code. **[checked]**

## Data flow
external bytes -> schema parse -> event -> pure transition -> effects -> journal (durable) -> announce. Announcing before the journal write is a defect (I1).

## Append-only journal
One writer, the supervisor. Children have no path to it: it is outside their root, and their file tools and sandbox refuse it. Each record carries a sequence, the previous record's hash and its own hash. A broken chain stops new work and is reported; it is never repaired silently.

## Children and pi's own compaction
We do not change pi's compaction threshold. pi still compacts long runs by itself, so the child's assignment lives in the **system prompt**. Measured with a fake model: in the user prompt its exact text was gone after compaction; in the system prompt it remained. Evidence: `docs/evidence/compaction/` (those probes set a threshold only to force a compaction, with the assignment passed by `--append-system-prompt`, in two pinned cases of 272k and 500k). Not covered: overflow compaction, repeated or failed compaction, real models, whether the summary request carries the assignment (only the last non-summary request was examined), and whether a model still follows it. Scope, check and limits are enforced by the supervisor and never depend on the model's memory.

## Scale limits
Default capacity 4 per supervisor; one supervisor per state directory. Raising either needs ticket 10's measurements.
That capacity is a separate limit from the live-run limit: it is the multi-agent coordinator's `capacity`, the most writer copies at once (in code the caller always passes it), while `limits.maxLive` (ticket 17; by default one per 1.5 GiB of memory, 1 to 8) caps how many child runs of the supervisor are live, and any child that writer work starts counts against both.
