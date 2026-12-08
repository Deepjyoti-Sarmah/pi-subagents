# pi-subagents

Subagents for the [pi](https://github.com/earendil-works/pi) coding agent. The parent pi session hands a task to a child pi process, and a supervisor decides whether the work is done by running a check itself. The child's own claim that it finished is never taken as evidence.

![pi-subagents demo: pi hands a task to a writer subagent, a live viewer pane follows it, and the supervisor's own test run decides it is done](docs/demo.gif)

Built for pi 1.6.0 and Node 22.19 or later. No runtime dependencies.

## What it does

- **Five tools in the parent:** `subagents_spawn`, `subagents_wait`, `subagents_check`, `subagents_cancel` and `subagents_list`.
- **Verified endings:** every run ends in exactly one state: `done` (a check passed), `unverified`, `blocked`, `failed`, `cancelled`, `timed_out`, `crashed` or `interrupted`. A check that times out counts as `unverified`, not as a pass.
- **Scope:** each child may change only the paths it was given. The supervisor enforces this, so it doesn't depend on the model remembering.
- **Sandboxed checks:** checks run with no network and no access to your home directory, under memory and task limits.
- **Crash recovery:** an append-only journal records every run. Each record carries the previous record's hash, so a broken chain stops new work instead of being repaired silently. Results are delivered once and survive extension reloads.
- **Live-run limit:** by default one live child per 1.5 GiB of memory (1 to 8). A run starts only while available memory is above 15% of the total. Extra spawns wait in a queue.
- **Viewer panes:** one read-only pane per run in herdr, tmux, zellij or Ghostty. It shows the tool calls, token counts and the final state. A pane closes when the run passes, and stays open when it fails so you can read why.

## Install

```sh
git clone https://github.com/Deepjyoti-Sarmah/pi-subagents
pi install ./pi-subagents
```

To try it for one session without installing:

```sh
pi --extension ./pi-subagents/src/extension.ts
```

## Configure

Create `~/.pi/agent/subagents.json`:

```json
{
  "agents": {
    "writer": { "model": "provider/model", "tools": ["read", "write", "edit"] }
  },
  "checks": {
    "verify": { "command": ["npm", "run", "verify"], "timeoutMs": 120000 }
  },
  "defaultCheck": "verify",
  "panes": { "enabled": true, "backend": "auto", "max": 4 }
}
```

A project's `.pi/subagents.json` is merged over this only when pi trusts the project. Every option, including the queue and memory limits, is described in [docs/pi-extension.md](docs/pi-extension.md).

## Does delegation help? A live trial

I ran a preregistered trial on a real model (gpt-6.2-sol). There were 80 paired tasks, each asking for 10 independent functions, run once by pi alone and once by pi with this extension. The pass thresholds were [written down](docs/evidence/ticket-13-protocol.md) before any model call.

| Measure | pi alone | pi + subagents |
| --- | --- | --- |
| Tasks completed | 80/80 | 80/80 |
| False `done` | 0 | 0 |
| Parent peak context (mean tokens) | 8,873 | 7,438 |
| Total tokens (mean) | 55,506 | 86,120 |
| Time per task (mean) | 85 s | 95 s |

The parent delegated in all 80 runs and started 223 child runs.

**The trial failed its main hypothesis.** Parent context dropped by 16.2% (95% interval for the paired difference: −1,866 to −1,002 tokens), short of the 20% target. Safety and completion passed. Delegation also cost about 55% more total tokens and about 10 seconds more per task. Raw data and the analysis: [docs/evidence/ticket-13-rerun/](docs/evidence/ticket-13-rerun/).

## How it is built and tested

- **Layers that only point down** (entry, features, adapters, core, ports, schema). `npm run rules` checks this. The core is a pure state machine with no I/O, clock or randomness. See [ARCHITECTURE.md](ARCHITECTURE.md).
- **Tests run the real pi binary.** Only the model provider and the clock are faked. Around 380 tests, written test-first.
- **Every safety rule has a mutant:** the rule is broken on purpose, a test must fail, then it is restored. The runs are recorded in a ledger under `docs/evidence/ledger`.

```sh
npm install
npm run verify   # typecheck, architecture rules, tests
```

## Limits

- pi doesn't expose a supported way to add a child's token usage to the parent's totals, so child usage is reported separately.
- A run still queued when the supervisor stops is not restarted. It ends `failed` and must be spawned again.
- Ghostty on Linux has no pane API, so each viewer opens in its own window. Windows of failed runs can't be closed by the next supervisor start.
- Compaction was tested with a fake model in two pinned cases, not with real models. See the "Children and pi's own compaction" section of [ARCHITECTURE.md](ARCHITECTURE.md).
- Default capacity is 4 writers per supervisor. Raising it needs more measurements.
