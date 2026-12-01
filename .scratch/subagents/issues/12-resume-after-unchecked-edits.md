# 12: Resume after edits made since the last check

**What to build:** A run whose child changed files after its last check can still be resumed, without the supervisor ever treating an unknown tree as known.

**Blocked by:** 04

**Status:** needs-decision

Today resume accepts only a tree that the journal recorded: the run's `run_accepted` tree, or the tree of a `checked` record (`src/supervisor.ts:531`, `:589`). If the child edits the root after its last check and then dies or is interrupted, the root matches none of those, and resume refuses with "the tree changed since the last saved tree". The work since the last check cannot be continued, only discarded by hand.

The refusal is safe, so this is not a correctness bug; it is lost work.

- [ ] decide how the edited tree becomes resumable (options below)
- [ ] a child that edits after its last check and is then killed can be resumed, and the resumed run's journal says which tree it started from and how that tree was recorded
- [ ] a tree changed by anyone after the run ended (not by the child) is still refused, or is accepted only through the decided explicit path
- [ ] resume still happens at most once per run, across restarts (keeps the 04 behaviour from 61d7c12)
- [ ] mutants: accept any tree; record the tree after the run ended; drop the explicit acknowledgement (if that option is chosen)

## Options

1. **Record the tree when the run ends.** On every ending (done, failed, interrupted by cancel or deadline), journal the root's tree, so the last durable point is the end of the run, not the last check. Does not help after a supervisor or PC crash, where no ending is written.
2. **Explicit override.** `resume` takes an acknowledgement (for example `acceptChangedTree: true`). The supervisor then reports which paths differ from the last saved tree, journals that report, and resumes from the current tree.
3. **Both.** 1 covers ordinary endings without asking; 2 covers crashes.

## Evidence

## Comments

Opened on 2026-12-01 from the 04 resume findings (merge 61d7c12).
