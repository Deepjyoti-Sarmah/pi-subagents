# pi-subagents

A subagent supervisor for pi 1.6.0. Read in this order: `GLOSSARY.md`, `.scratch/subagents/spec.md`, `ARCHITECTURE.md`, `CODE_STYLE.md`, `TESTING.md`, `INTEGRITY.md`, then your ticket. All of them are binding. If two disagree, stop and say so.

This runs in production and at scale. Prefer boring, small and provable.

## Rules
- TypeScript run directly by Node (type stripping): erasable syntax only, explicit `.ts` imports, no added runtime dependencies, no `any` anywhere.
- TDD, one vertical slice at a time: write the test, run it, SEE IT FAIL for the right reason, then implement. Record every red, green and mutant run with `tools/ledger.ts`; typed-in output is not evidence.
- Test only at the seams: S1 and S2 in the spec are the product's, and S3 is the command line of the tools (`TESTING.md`). Run the real pi binary; fake only the model provider and the clock. Never mock our own modules.
- Tests never call a real model, never read `~/.pi/agent/auth.json`, and never write outside a temp directory or this repo. Every test child gets its own `PI_CODING_AGENT_DIR`.
- Kill only processes you started, by pid. Never `pkill`/`killall` by name. Never touch `~/Documents/Assigment` or `~/.pi`.
- Never signal pid `-1` or `0` (`kill(-1)` outside a PID namespace logs out the whole desktop). A negative pid only for a process group you started. `kill(-1)` only in code that provably runs as pid 1 inside `bwrap --unshare-pid`; every path that can run without bwrap must skip it, and a test of an uncontained path must assert no such signal is sent. No `loginctl`, `systemctl --user stop/kill`, or anything else that ends a session.
- No fixed sleeps as assertions: wait for an event with a deadline.
- A verifier timeout is `unverified`, not a failure and not a pass.
- Every safety rule needs a mutant: break the rule, show a test fails, restore it.
- Before reporting: `npm run verify` passes, and no processes or temp directories are left behind.
- `prototype/` is read-only reference. It encodes measured decisions; do not import it.
- pi is at `~/.pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent` (docs in `docs/`). Verify API claims there.

## Agent skills
### Issue tracker
Local markdown under `.scratch/`. See `docs/agents/issue-tracker.md`.
### Domain docs
Single-context. See `docs/agents/domain.md`.
