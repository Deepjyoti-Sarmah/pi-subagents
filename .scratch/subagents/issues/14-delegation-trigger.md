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
- 2026-12-01, lever (d) review (no model calls). **Delegation was impossible in tickets 11 and 13.** `trial-blocks.ts build` wrote `subagents: {}`, so the children arm had no agent types: the supervisor did not start, and every spawn would have been refused. The parent was never told any agent type name. The six tools also all shared one summary line ("Supervise delegated work…"), which says nothing about what delegating is for. The parent never tried to spawn, so the recorded numbers stand, but neither trial tested delegation. Ticket 11's results are left unchanged.
  Fixes: build writes a `worker` agent type (the trial model; read/grep/find/ls/write/edit). drive refuses a config with no agent type. The spawn tool says what delegating is for (a fresh context, so the child's reading stays out of the parent's) and lists the configured agent types. Each tool has its own summary, and the spawn parameters have descriptions. An unknown-agent refusal names the configured types. The task text is unchanged, so this does not count as prompting.
  Ledger: 1257–1259 red, 1260–1262 green. 1255 and 1256 are greens I recorded before their reds by mistake; ignore them. Verify: 1176/1180 pass, and the 4 failures are the known hard-link tests.
