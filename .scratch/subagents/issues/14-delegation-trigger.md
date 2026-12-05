# 14: Find what makes the parent delegate

**What to build:** Before another comparison, find a setup in which the parent actually starts children, so a later H1 trial measures delegation rather than tool-definition overhead.

**Blocked by:** 13

**Status:** closed (2026-12-05): the trigger (holdOpen + split hint) works, and child work under a real provider is now shown (ticket 13 rerun, c7bbd99).

Tickets 11 and 13 (pilot) both had 0 child runs. In ticket 13's pilot, 10-function blocks still took about 1 minute and fit easily in one context. The children arm's peak context was 11–16% above solo, purely from the extension's tools.

- [ ] owner picks which levers to try (each is a separate small probe, few runs, unrecorded):
  - (a) the task text suggests delegating ("split this among sub-agents where it helps")
  - (b) blocks too big for one context: many modules with real reading, or a context budget the parent cannot fit alone
  - (c) a direct test of the children tool: the task requires children, and we measure correctness, cost and false DONE of delegated work
  - (d) review the extension's tool descriptions and system prompt for anything that discourages use
- [ ] a probe counts as a success only if the children arm starts children in most runs; the threshold is fixed before the probe runs
- [ ] no provider call until the owner says go for each probe
- [ ] if a lever works, write a new protocol for a recorded trial (ticket 11/13 protocols and results stay unchanged)

## Comments
- 2026-12-01, lever (d) review (no model calls). **Delegation was impossible in tickets 11 and 13.** `trial-blocks.ts build` wrote `subagents: {}`, so the children arm had no agent types: the supervisor did not start, and every spawn would have been refused. The parent was never told any agent type name. The six tools also all shared one summary line ("Supervise delegated work…"), which says nothing about what delegating is for. The parent never tried to spawn, so the recorded numbers stand, but neither trial tested delegation. Ticket 11's results are left unchanged.
  Fixes: build writes a `worker` agent type (the trial model; read/grep/find/ls/write/edit). drive refuses a config with no agent type. The spawn tool says what delegating is for (a fresh context, so the child's reading stays out of the parent's) and lists the configured agent types. Each tool has its own summary, and the spawn parameters have descriptions. An unknown-agent refusal names the configured types. The task text is unchanged, so this does not count as prompting.
  Ledger: 1257–1259 red, 1260–1262 green. 1255 and 1256 are greens I recorded before their reds by mistake; ignore them. Verify: 1176/1180 pass, and the 4 failures are the known hard-link tests.
- 2026-12-01 probes (unrecorded, seed 20261214, codex gpt-6.2-sol, 3 pilot blocks).
  - **(d) re-probe, task text unchanged:** 0 of 3 children-arm runs spawned. All 6 runs were done and correct, about 1 minute each. **(d) fails** the threshold of at least 2 of 3.
  - **(a) probe, task text suggests splitting:** the first children run (pilot-1) **spawned a `worker`** for 3 of the 10 functions, then ended its turn as the tool says to. pi `-p` exits once the parent settles. Nothing had finished, so `agent_before_settle` did not continue, and session shutdown closed the supervisor. The child was cancelled 3 s after it started ("the supervisor was closed"), and the run ended not done. `drive` then crashed: "non-done rows need a failure reason". The probe stopped after 1 run and the threshold was not evaluated.
  - New defects:
    1. In a non-interactive session (`-p`), "spawn and end your turn" kills every child. The parent needs to stay alive while runs are still active.
    2. `drive` gives no failure reason for a parent that ends without done, so it crashes instead of recording the row.
- 2026-12-01 fixes for the probe defects (ledger: red 1263–1264, green 1265–1266; verify 1178/1182, only the 4 known hard-link failures):
  1. New user-level `holdOpen` option in subagents.json. When the parent is about to settle with nothing to deliver but runs are still active, the extension waits for them and then delivers them in the same settle, within the three-turn cap. `drive` turns it on for the children arm, because `-p` exits on settle. It is off by default, so interactive sessions behave as before.
  2. `drive` gives a parent that ends without DONE the failure reason "the parent ended without claiming DONE", so the row is recorded instead of crashing.
- 2026-12-01 probe (a) rerun after the holdOpen fix. Seed 20261214, codex gpt-6.2-sol, 3 pilot blocks, prompt asks for splitting. **Passes: 3 of 3 children-arm runs delegated** (3 child runs each). All 6 rows done, valid and correct.

  | block | children: peak / total tokens / time | solo: peak / total tokens / time |
  |---|---|---|
  | pilot-1 | 6998 / 38950 / 90 s | 8179 / 39930 / 81 s |
  | pilot-2 | 6837 / 32801 / 86 s | 8112 / 40424 / 86 s |
  | pilot-3 | 7133 / 40727 / 94 s | 8475 / 54874 / 70 s |

  Parent peak was 14–16% lower with children. 3 pairs is a probe, not a trial result.
- 2026-12-02 **main trial result (amended protocol: split hint + holdOpen): FAIL on H1, safety and completion pass.** 80/80 valid pairs, codex gpt-6.2-sol, seed 20261213. Evidence: docs/evidence/ticket-13-main/.
  - Parent peak: solo 8,992 vs children 7,739. Paired difference −1,253 (95% CI −1,725 to −821), a **13.9% reduction**, under the 20% bar. The interval is entirely below 0, so the drop is real but small.
  - False DONE 0/80 in both arms (upper bound 4.6%). Completion 80/80 in both arms.
  - Delegation: 80/80 children-arm runs delegated, 219 child runs in total (about 2.7 per run).
  - Time: children 174 s vs solo 89 s (about 2×). Parent total tokens 40.8k vs 56.2k, but child usage is not counted (childTokens 0), so total cost cannot be compared.
  - Before the trial counted, one attempt stopped on its 2nd run when /tmp filled up (the 244 MB agent template was copied per run). It was restarted from t01 with a slim template. The partial row is kept out of the record.

## Correction (2026-12-02)

The zero child tokens were not a counting fault. Every one of the 219 child runs in the main trial ended `failed` with "the model request failed: fetch failed: getaddrinfo EAI_AGAIN chatgpt.com" after 4 requests. The child bwrap mounts `--tmpfs /run`, and on this host `/etc/resolv.conf` links to `/run/systemd/resolve/stub-resolv.conf`, so name lookup failed inside the sandbox. Fixed by binding the resolver directory back read-only (test `a contained child can read the host's resolver configuration`; ledger red 1267/1268, green 1269). Usage capture is correct: a real codex `message_end` passes our schema. Consequence: ticket 13's main-trial numbers compare solo against a parent whose children all failed, so they do not measure delegation.

## Blocked children (2026-12-02)

In the 2-block live probe, 2 of 6 child runs implemented their functions, then ended blocked because they had no shell to run code (the instructions said not to report unverified work). Fixed in branch verify-means: the instructions now define verification as reading back the work, and say that being unable to run code is not a blocker. Ledger 1272 red, 1273 green. This has not been checked against a live model yet.

Live check (2026-12-02, same 2 blocks): all 4 child runs ended unverified with 0 challenges, none blocked. All 4 parent runs ended done with ground truth complete.

## Closed (2026-12-05)

Ticket 13's completed rerun (80/80 valid pairs, c7bbd99) answers both open points:
- **Delegation happens:** all 80 children-arm runs delegated, 223 child runs (about 2.8 per block).
- **Child work under a real provider is shown:** children reached the provider with no DNS, sign-in or sandbox failures. Mean child tokens were 49,657 per children-arm run, so child usage is counted.
- Delegated work was safe and complete: false DONE 0/80, completion 80/80 in both arms.

The H1 result itself (16.2% lower parent peak, failing the 20% bar) belongs to ticket 13. No further probes are planned.
