# 14: Find what makes the parent delegate

**What to build:** Before another comparison, find a setup in which the parent actually starts children, so a later H1 trial measures delegation rather than tool-definition overhead.

**Blocked by:** 13

**Status:** open; waiting for the owner's decisions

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
