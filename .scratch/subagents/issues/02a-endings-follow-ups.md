# 02a — Endings follow-ups

**Status:** done (2026-12-06). All five items are fixed on main (follow-ups 58c814f, f3bea97); evidence per item below.

Minor findings from the ticket 02 round 3 review (approved, ledger entry 921, reviewer rv-02-r3, HEAD aff567d). None blocked the merge. Each fix follows the normal flow: red, green, independent review, gate.

## 1. Request-budget policy lives in three places

Requests are counted, and decisions made, in `src/adapters/pi-process/start-child.ts` (kills at the hard limit, allows a valid finish on the last request), `src/core/run.ts` (`request_ended`, hard stop) and `src/child/extension.ts` (warning, forced finish). The thresholds are shared through `src/schema/request-budget.ts`, but the adapter decides policy itself.

- The adapter should only report facts (a request ended, whether it held a valid finish). The pure state machine in `src/core/run.ts` decides kill or accept.
- Remove the duplicate branch in `start-child.ts` `pastHardLimit`, where both arms call `reportRequestEnded(false)`.
- Acceptance: the existing budget tests still pass. A test shows the adapter holds no limit logic, for example the state machine alone drives the hard stop.

- **Done:** `src/adapters/pi-process/start-child.ts` holds no budget logic (the `pastHardLimit` branch is gone); `src/core/run.ts` alone decides the hard stop. Test: "the supervisor hard-stops from reported request endings without adapter limit policy" (`test/endings.test.ts:244`); mutant "no hard stop" killed, ledger 1458.

## 2. Nested ternary picks the prompt text

`src/features/runs/drive-run.ts:137-147` picks the prompt through a four-level nested ternary that re-tests `state.phase === "running"`.

- Replace it with a small named function in core that maps state to the prompt kind.
- Acceptance: the behaviour is unchanged (endings tests pass), and the code meets CODE_STYLE.

- **Done:** `promptKind(state)` in `src/core/run.ts`, used by `drive-run.ts`.

## 3. Mutant evidence does not map one to one to the spec

The spec names five mutants: unlimited reminders, a reminder on a provider error, blocked reported as done, no forced finish, and no hard stop. REPORT.md cites mutant entries under other labels.

- Record one ledger `mutant` entry per spec mutant, labelled after it, each shown to be killed.
- Acceptance: five mutant entries, one per spec mutant, all killed.

- **Done:** ticket 02 mutants recorded one per spec mutant, all killed: ledger 1453, 1454, 1455, 1456 and 1457 (no forced finish, child and supervisor), 1458.

## 4. A blocked claim after a forced finish, with no check, is still challenged

`claimed()` in `src/core/run.ts` challenges a blocked claim that came after a forced finish when there is no check. That spends requests up to the hard limit. With a check, a forced finish gets no repair or challenge.

- Owner decision (2026-11-27): after a forced finish, a blocked claim with no check ends `blocked` at once, with no challenge, matching the no-repair rule.
- Acceptance: a test for the chosen behaviour, with its request count.

- **Done:** test "a forced blocked claim without a check ends without a challenge" (`test/endings.test.ts:346`).

## 5. Malformed calls in one message count toward the cap together

The malformed-argument counter in `start-child.ts` adds up every malformed call in one message, so one message with three bad calls fails at once.

- Owner decision (2026-11-27): the cap counts calls, as now. One message with three malformed calls fails at once.
- Acceptance: a test for one message with three malformed calls, asserting the outcome chosen.
- **Done:** test "three malformed tool calls in one message fail immediately" (`test/endings.test.ts:126`).
