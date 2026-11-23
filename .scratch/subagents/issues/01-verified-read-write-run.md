# 01: A run that uses tools, finishes, and is verified

**What to build:** Spawning an assignment starts a real child that uses tools and calls `finish`; the supervisor runs the check on a frozen copy and reports `done`. Every fact is journaled before it is announced.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] spawn resolves before the run ends; the child really edits a file in its root
- [ ] a passing check gives `done`; no check gives `unverified`; a failing check never gives `done`
- [ ] the check runs on a frozen copy: the copy is judged, and the root is unchanged by judging
- [ ] a check that times out or cannot start gives `unverified`, never `failed` (I7)
- [ ] the terminal record is fsynced before wait/subscribe sees it, and is written exactly once (I1)
- [ ] finish arguments are validated; an empty summary is rejected and the child may retry
- [ ] close() leaves no process behind
- [ ] mutants: skip the check; judge the live root; announce before journaling; map verifier timeout to failed

## Evidence

## Comments
