# 13: Live trial on tasks big enough to delegate

**What to build:** A second live comparison where delegating can actually pay off, so H1 tests delegation rather than the cost of the extension's tool definitions.

**Blocked by:** 11

**Status:** reopened (2026-12-02): main-trial result is INVALID. All 219 child runs failed on DNS (EAI_AGAIN chatgpt.com) because the child sandbox hid /etc/resolv.conf (fixed in merge of child-dns); the children arm was effectively solo after failed delegation. Needs a rerun after the owner says go.

Ticket 11 (95df981, `docs/evidence/ticket-11-live/`) failed its pre-registered rule, but it did not test the idea. The parent spawned 0 children in all 40 children-arm runs, because every task was small (one or two functions, ~25 s, ~10k tokens). Parent peak context rose 29% from the tool definitions alone. Block n10 also had a defective check: a BigInt answer crashed the check's JSON printing, and its expected value is not exactly representable as a Number.

- [x] owner decides the open questions below before anything is built
- [x] new task blocks large enough that a solo parent's context grows a lot: several files or modules, independent subparts that can be split up, real reading needed (for example, a feature across 4–8 files, or one failing test in each of several packages)
- [x] grader positive and negative controls for every block; no check that can crash on a valid answer (fix the n10-style serialization; print with a BigInt-safe replacer)
- [x] arms, thresholds, sample size, and the delegation-prompt policy written into a new protocol before the first live call; ticket 11's protocol and results left unchanged
- [x] report how often the children arm actually delegates (child runs per block), next to H1, so "no delegation" can't pass for "no effect" again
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

2026-12-01, owner: "go with your answers". Decisions: (1) the parent chooses freely, with no delegation hint; (2) 80 pairs; (3) a 3-block unrecorded pilot, outside the main set; (4) openai-codex gpt-6.2-sol; (5) 45-minute timeout. Written into `docs/evidence/ticket-13-protocol.md` before any call.

Built: `tools/ticket-13-blocks.ts` → `docs/evidence/ticket-13-blocks/{blocks,pilot}.json` (80 + 3 blocks, 10 functions each; n10 fixed; controls pass). `trial-blocks.ts`: BigInt-safe check output, `--timeout-ms`. `live-trial.ts analyze`: `--min-pairs`, `delegation` summary. Ledger: red 1244–1247, green 1248–1251, mutants 1252–1254 (no BigInt replacer; never counts delegation; ignores --min-pairs).

- 2026-12-01 pilot (not part of the record): 3 blocks × 2 arms, all 6 runs valid, done and correct, about 1 minute each. **0 child runs** in the children arm. Its parent peak context was 11–16% higher than solo. Per the protocol, the owner decides whether to run the main trial or stop.
- 2026-12-02 **main trial result (amended protocol: split hint + holdOpen): FAIL on H1, safety and completion pass.** 80/80 valid pairs, codex gpt-6.2-sol, seed 20261213. Evidence: docs/evidence/ticket-13-main/.
  - Parent peak: solo 8,992 vs children 7,739. Paired difference −1,253 (95% CI −1,725 to −821), a **13.9% reduction**, under the 20% bar. The interval is entirely below 0, so the drop is real but small.
  - False DONE 0/80 in both arms (upper bound 4.6%). Completion 80/80 in both arms.
  - Delegation: 80/80 children-arm runs delegated, 219 child runs in total (about 2.7 per run).
  - Time: children 174 s vs solo 89 s (about 2×). Parent total tokens 40.8k vs 56.2k, but child usage is not counted (childTokens 0), so total cost cannot be compared.
  - Before the trial counted, one attempt stopped on its 2nd run when /tmp filled up (the 244 MB agent template was copied per run). It was restarted from t01 with a slim template. The partial row is kept out of the record.

## Rerun (2026-12-02, after the DNS and blocked-children fixes)

The codex usage limit ("Codex error: The usage limit has been reached") stopped the run partway: 46 runs per arm failed at startup. 34 pairs are valid, all with ground truth complete in both arms, and all 34 delegated. Child endings: 97 unverified, 1 timed_out, 1 blocked (a real ambiguity). Over the 34 pairs, the median change in parent peak tokens with children is -22.2%, lower in 29 of 34. Median total-token ratio (children/solo) 1.61; median time ratio 1.10. This is incomplete: the remaining 46 blocks need a rerun once the usage limit resets.

## Rerun continued (2026-12-04): 50 of 80 valid, stopped on Codex sign-in

- Ran the 46 blocks missing from 2026-12-02 (n10, n16–n20, c01–c20, d01–d20) with the same settings (blocks-split, holdOpen, codex gpt-6.2-sol, seed 20261213, 45 min). Canary n10 first: valid, 3 child runs, all done.
- 16 new valid pairs (n10, n16–n20, c01–c10). With the 34 from 2026-12-02 that makes **50/80 valid**. c11–c14 are invalid: every run exited in under a second with `OpenAI Codex token refresh failed (401) refresh_token_reused`. Each run had its own copy of auth.json; once one copy refreshed the single-use refresh token, every other copy was dead. The driver was stopped after c14. c11–c20 and d01–d20 (30 blocks) remain.
- Caveat: today's arm order was drawn from seed 20261213 over the 46-block list (and the canary alone), not over the full 80, so it differs from the order the 80-block run would have given. It is still a seeded random order.
- Raw rows and configs: docs/evidence/ticket-13-rerun/. No analysis yet; it waits for all 80.
- 2026-12-04, later: the harness now links each run's auth.json to the template's single file (fix commit above, ledger 1384–1386), so a refresh is seen by every run. The config for the last 30 blocks (c11–c20, d01–d20; same settings) is `docs/evidence/ticket-13-rerun/trial-last30.json`. It has not been run; it needs the owner to sign in again and give a separate go. Its arm order is drawn from seed 20261213 over these 30 blocks.
- 2026-12-04, after the owner signed in again: the last-30 run was stopped at block 1 (c11). The sign-in worked (no 401, no usage limit), but every delegated child failed with `Credential store read failed for openai-codex: EROFS: read-only file system, mkdir '.../agent-template/auth.json.lock'`. The child sandbox mounts everything read-only except the run's agent folder, so pi could not create its lock beside the linked file in the template. c11-children ended unverified with 2 failed child runs. c11-solo was done. Both c12 rows failed because the driver was stopped mid-block. **None of these 4 rows count as valid pairs.** They are not committed, and the auth copies are deleted. Still 50/80 valid.
- Fix (no live calls): the driver now copies the template's auth.json once into `<work>/auth/` (mode 700/600), and links every run's auth.json there. When a child's agent folder holds a linked auth.json, the child sandbox also binds that file's folder writable, so pi can lock it. Test: a delegated fake-provider child with a dummy auth.json. It failed on the old code with the same EROFS (ledger red 1389), passes now (green 1390), and fails again when the extra bind is removed (mutant 1391). Entry 1387 was a red run whose assertion order hid the EROFS; it was superseded by 1389. The last 30 blocks still need fresh dirs, a fresh sign-in and a separate go.
- 2026-12-04, owner ruling: the product sandbox stays as tight as before. The symlink-following bind from bf12325 is reverted in start-child. Instead, the supervisor takes an explicit, opt-in `containment.writablePaths` (absolute folders, default none), set through the user-level `writablePaths` in subagents.json. Project config cannot set it. The trial driver writes `writablePaths: [<work>/auth]` into the children arm's subagents.json. New tests in test/writable-paths.test.ts: a child cannot write the folder a linked auth.json points into (red 1392 on bf12325), and it can write a folder that is named (red 1393 after the revert). Green 1394 covers these plus live-trial-drive. Mutants: 1395 (option ignored) and 1396 (trial omits the folder, giving the same EROFS). Still no live calls; the last 30 blocks still need the owner's go.

## Rerun result (2026-12-05): 80/80 valid pairs, FAIL on H1, safety and completion pass

The last 30 blocks (c11–c20, d01–d20) ran on c1f37c3 with the opt-in writable auth folder. All 60 rows were valid, with no auth, usage-limit or EROFS errors. They were merged with the 50 valid pairs from 2026-12-02/04 (`merged-80.jsonl`) and analyzed with `--min-pairs 80`. Evidence: docs/evidence/ticket-13-rerun/ (`raw-2026-12-05.jsonl`, `trial-record-2026-12-05.jsonl`, `analysis.json`, `retained.jsonl`).

- **H1 (parent peak):** solo 8,873 vs children 7,438. Paired difference −1,435 (95% CI −1,866 to −1,002), a **16.2% reduction**, under the 20% bar, so H1 fails. The interval is entirely below 0: the drop is real but small. Children had the lower peak in 64 of 80 pairs.
- **False DONE:** 0/80 in both arms (upper 95% bound 4.6%). Safety passes.
- **Completion:** 80/80 in both arms (lower 95% bound 95.4%). Paired difference 0, so non-inferiority passes.
- **Delegation:** 80/80 children runs delegated, with 223 child runs in total (2.8 per block on average). No run had zero delegation.
- **Child tokens:** mean 49,657 per children run. Mean parent tokens were 36,463.
- **Total tokens:** solo 55,506 vs children 86,120, a **1.55× ratio**.
- **Time:** solo 85.2 s vs children 95.3 s, a **1.12× ratio**.
- **Arm-order caveat:** the arm order was drawn from seed 20261213 separately for each batch (the 34-pair run, the canary/rest batch, and this last-30 batch), each time over that batch's blocks, not once over all 80. The order is still balanced within each batch, but it is not the single pre-registered draw.
