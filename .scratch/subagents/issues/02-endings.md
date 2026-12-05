# 02: Children that stop early, give up, lie or overrun

**What to build:** Every way a child can end short of success is handled with bounded attempts.

**Blocked by:** 01

**Status:** done (merged b367cbe; follow-ups 58c814f, f3bea97). Mutants run 2026-12-05: all caught (ledger 1453-1458).

- [x] text without finish: at most 3 reminders, then `failed`
- [x] a provider error gets zero reminders
- [x] rejected finish: repair with check output, at most 2, then `failed`
- [x] `blocked` runs the check first (a pass is `done`, with the claim recorded), then at most 2 challenges, then `blocked`
- [x] soft budget warns once; at 1.5x only `finish` remains available; 3 more requests, then a hard stop (budget optional (owner))
- [x] an empty response, a truncated stream and malformed tool arguments each end in a defined state
- [x] mutants: unlimited reminders; remind on provider error; blocked reported as done; no forced finish; no hard stop (all caught by test/endings.test.ts: ledger 1453, 1454, 1455, 1456 and 1457 (no forced finish, in the child and in the supervisor), 1458)

## Evidence

## Comments

Decided by the user on 2026-11-24:

- The request budget is optional (`limits.requests`) and has no default.
- A finish that came only after the budget forced it, then rejected by the check, gets no repair. It ends `failed`, or `blocked` if the child said blocked.
- A child that says blocked when there is no check gets up to 2 challenges, then `blocked`.
- A child that says blocked when the check cannot run ends `unverified`, with the blocked claim kept in the result.

Told to the user, who did not object: every request counts, including pi's own retries, and counters never reset.
