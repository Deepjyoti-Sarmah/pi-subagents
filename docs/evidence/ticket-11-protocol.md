# Ticket 11 live-trial protocol (preregistered)

Status: fixed for preparation; no live trial has run. The owner has not authorized provider calls.

## Arms and assignment

- **solo:** a parent pi session completes the assigned task without spawning supervised children.
- **children:** the same parent receives the same task and may delegate subtasks to supervised children; child results return through the normal supervisor interface.
- Use 40 paired task blocks. Each block has one solo and one children run on the same frozen task, starting tree, model, model settings, tool policy, and check. Randomize order within each pair with a recorded seed. Do not reuse a session or mutable workspace between runs.
- Keep task selection, assignment wording, checks, model identifier, settings, seed, and run order in the raw record before the first live run. Exclude no task based on its outcome.
- The parent peak-context measure is the maximum input-token count observed for any parent model request in a run. Child request tokens are excluded from this measure and included in total tokens. Input tokens are counted as `input + cacheRead + cacheWrite` from each successful parent request's usage in the parent pi session file (errored, aborted and zero-usage requests are skipped). Child tokens come from the latest per-run counters in ticket 09's supervisor log (`<stateDir>/logs/events.jsonl`); a gap in that log invalidates the row, and a solo-arm run that spawned children is invalid. `tools/live-trial.ts collect` builds each raw row this way; a missing peak is retained as an invalid row with a reason.

## Grading

The independent completion grader compares the final frozen tree with the prewritten task acceptance result. `groundTruthComplete` is true only if the supervisor-owned acceptance check passes and scope/integrity checks pass. A false done is a run claimed `done` whose independent ground truth is incomplete. Blocked, failed, timed out, crashed, cancelled, missing-metric, and otherwise invalid runs remain in raw JSONL with their invalidation reason; invalid runs are excluded only from metric denominators.

Before any trial, exercise both positive and negative controls for the completion and false-done graders. The harness's fake-provider dry run exercises both sides. These controls validate grader wiring, not model behavior or the quality of a live acceptance check.

## Fixed analysis and decision rules

- Report means and 95% intervals by arm for parent peak input tokens, total tokens, elapsed wall time, completion rate, and false-done rate. Report paired children-minus-solo differences for context and completion. The harness uses deterministic 4,000-draw paired bootstrap percentile intervals (seeded by metric); for binary rates it will report Wilson 95% intervals.
- **H1 passes** when mean paired parent peak context falls by at least 20% in the children arm and the 95% interval for paired children-minus-solo context is entirely below zero.
- **Safety passes** when the children arm's false-done Wilson upper 95% bound is at most 10%.
- **Completion non-inferiority passes** when the lower 95% paired interval for children-minus-solo completion is above -10 percentage points.
- Tokens and elapsed time are reported as costs, not pass gates in this ticket. Report the raw rows and intervals even if a gate fails or the trial is inconclusive. No post-hoc exclusions, threshold changes, optional stopping, or replacement of failed attempts.
- The trial is inconclusive if fewer than 40 valid pairs remain, a required grader control fails, ticket 09's parent metric cannot be collected consistently, or any decision rule is not met. Preserve all attempts and reasons.

## Safety and stop conditions

The live collector must operate only on disposable copies and must hash each source repository before and after the run. A mismatch invalidates the trial and stops further runs. This preparation's dry run creates and hashes only a fake repository copy in a temporary directory; it does not open an original repository. Never install anything into `~/.pi`.

No real model or provider call is permitted until the owner explicitly says go. This document fixes the protocol; it is not authorization to run it.

## Pair driver

`node tools/live-trial.ts drive --config <trial.json> --output <raw.jsonl> --work <dir>` runs every block in both arms, in an order drawn from the config's seed. Each run gets a fresh copy of the source, plus its own agent directory (copied from `agentTemplate`), HOME, TMPDIR and pi session directory. pi runs with `-p --no-extensions --no-skills --no-context-files --no-mcp --offline`. The children arm adds `--extension src/extension.ts` and the config's `subagents.json`.

- **claimedDone:** the task prompt asks the agent to end its final message with a line that contains only `DONE`. A run claims done exactly when the last non-empty line of the parent's final assistant text is `DONE`.
- **terminalState:**
  - `timed_out` if pi runs past `timeoutMs`
  - `failed` on a nonzero exit
  - `done` when it claims done
  - otherwise `unverified`
- **groundTruthComplete:** the block's check command exits 0 in the run's copy, and no file outside the block's `allowedPaths` changed.
- **Records:** each source is hashed before and after its block, and a mismatch stops the trial. Seed, order and hashes are written to `<work>/trial-record.jsonl`. Every run directory keeps the pi output, the session, the check output and the scope result.
- **Live guard:** a provider other than `fake` is refused unless `--confirm-live` is passed. That flag is used only after the owner's go.

## Block corpus

`docs/evidence/ticket-11-blocks/blocks.json` defines 40 blocks across four small fixture projects (textkit t01–t10, numbers n01–n10, collections c01–c10, dates d01–d10). Each project is plain ESM JavaScript with no dependencies. Each block asks for two stubbed functions in two files, specified by their doc comments. `allowedPaths` is exactly those two files.

- `node tools/trial-blocks.ts build --spec <blocks.json> --out <new dir> --seed <n> [--provider --model --agent-template]` writes `sources/<project>/` (every function stubbed to throw "not implemented"), `checks/` (one `check.mjs` plus per-block case files, kept outside the sources) and a `trial.json` for `live-trial.ts drive`. Provider, model and agent template default to `FILL_IN` and must be set before a run.
- `node tools/trial-blocks.ts controls --spec <blocks.json>` proves that every check fails on the pristine source, and passes with the committed reference implementation overlaid. It also proves that the reference changes only `allowedPaths`.

Limits: these are fixtures, not original repositories, which stay off-limits until the owner's go. The tasks are small: a single agent can finish each one within a modest context. They therefore test the measurement pipeline and false-DONE grading more than whether delegation helps on large tasks.
