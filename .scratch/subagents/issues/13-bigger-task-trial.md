# 13: Live trial on tasks big enough to delegate

**What to build:** A second live comparison where delegating can actually pay off, so H1 tests delegation rather than the cost of the extension's tool definitions.

**Blocked by:** 11

**Status:** needs-owner-decisions

Ticket 11 (95df981, `docs/evidence/ticket-11-live/`) failed its pre-registered rule, but it did not test the idea. The parent spawned 0 children in all 40 children-arm runs, because every task was small (one or two functions, ~25 s, ~10k tokens). Parent peak context rose 29% from the tool definitions alone. Block n10 also had a defective check: a BigInt answer crashed the check's JSON printing, and its expected value is not exactly representable as a Number.

- [ ] owner decides the open questions below before anything is built
- [ ] new task blocks large enough that a solo parent's context grows a lot: several files or modules, independent subparts that can be split up, real reading needed (for example, a feature across 4–8 files, or one failing test in each of several packages)
- [ ] grader positive and negative controls for every block; no check that can crash on a valid answer (fix the n10-style serialization; print with a BigInt-safe replacer)
- [ ] arms, thresholds, sample size, and the delegation-prompt policy written into a new protocol before the first live call; ticket 11's protocol and results left unchanged
- [ ] report how often the children arm actually delegates (child runs per block), next to H1, so "no delegation" can't pass for "no effect" again
- [ ] fixture corpus only; sources hashed before and after each block; all raw rows kept
- [ ] no live call until the owner says go (cost: each block will cost several times what a ticket 11 block did)

## Open questions for the owner

1. **Prompting:** leave the parent free to choose (tests real use), or tell it to delegate the independent parts (tests the mechanism)? Or run both as separate arms.
2. **Sample size and safety bound:** with 40 pairs, one false done breaks the 10% Wilson bound. Options: more pairs (about 80 allows 2), keep 40 and accept zero tolerance, or change the safety rule.
3. **Pilot:** allow a small unrecorded pilot (for example 3 blocks) to check that the tasks trigger delegation, with the pilot blocks excluded from the main set?
4. **Model:** keep openai-codex gpt-6.2-sol so results are comparable with ticket 11?
5. **Timeout:** 15 minutes per run worked for small tasks; bigger tasks may need 30–45.

## Evidence

## Comments
