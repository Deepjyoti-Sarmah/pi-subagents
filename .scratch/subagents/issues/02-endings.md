# 02: Children that stop early, give up, lie or overrun

**What to build:** Every way a child can end short of success is handled with bounded attempts.

**Blocked by:** 01

**Status:** ready-for-agent

- [ ] text without finish: at most 3 reminders, then `failed`
- [ ] a provider error gets zero reminders
- [ ] rejected finish: repair with check output, at most 2, then `failed`
- [ ] `blocked` runs the check first (a pass is `done`, with the claim recorded), then at most 2 challenges, then `blocked`
- [ ] soft budget warns once; at 1.5x only `finish` remains available; 3 more requests, then a hard stop
- [ ] an empty response, a truncated stream and malformed tool arguments each end in a defined state
- [ ] mutants: unlimited reminders; remind on provider error; blocked reported as done; no forced finish; no hard stop

## Evidence

## Comments
