# 11: Live Codex evidence

**What to build:** Repeat the controlled comparison on a real model, at parent level.

**Blocked by:** 07, 09

**Status:** done (trial run; pre-registered result: fail)

- [x] only after the user says go; original repositories untouched and proven so
- [x] arms and pass thresholds fixed in writing before running; graders with positive and negative controls
- [x] H1: parent peak context, with and without children; false done; completion; tokens; time; with confidence intervals
- [x] all raw rows kept, including failures and invalidated runs with the reason

## Evidence

2026-12-01, live run after the owner's go. Provider openai-codex, model gpt-6.2-sol, seed 20261201, 40 paired blocks (80 runs) on the fixture corpus only. Raw files are in `docs/evidence/ticket-11-live/` (raw.jsonl, retained.jsonl, trial-record.jsonl, trial.json; scratch paths redacted, no credentials). A one-block pilot (t01) ran first in a separate work directory and is not part of the record.

- All 40 source trees hashed the same before and after their block. Grader controls passed for 40 blocks before the run. 80/80 rows valid, none invalidated.
- **Child runs: 0 in all 40 children-arm runs.** The model never delegated.
- Parent peak context: solo 2587 [2498, 2678], children 3346 [3240, 3465]. Paired children − solo +759 [+686, +837], a 29% *increase* (the extension's tool definitions add to every request). **H1 fails.**
- False done: 1/40 in each arm, Wilson upper bound 12.9% > 10%. **Safety fails.** Both are block n10: a correct-looking BigInt answer to "exact without overflow for n <= 60" crashed the check (`TypeError: Do not know how to serialize a BigInt`, see n10-solo-check.txt). The expected value 118264581564861424 cannot be exactly represented as a Number. This is a defect in the block, not a model error, but the protocol forbids excluding it after the fact.
- Completion 97.5% in both arms, paired difference 0 [0, 0]. **Non-inferiority passes.**
- Total tokens: solo 10533, children 15059. Elapsed time: solo 24.9 s, children 25.6 s.
- Pre-registered decision: **fail**.

Reading: these tasks are small enough that the parent never chose to spawn, so the trial measured only what the extension's tools cost, not the effect of delegating. Also, with n = 40, a single false done exceeds the safety bound.

## Comments
