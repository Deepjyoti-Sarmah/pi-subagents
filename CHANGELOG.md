# Changelog

## 0.1.0 (2026-12-08)

First release. Built for pi 1.6.0 and Node 22.19 or later. No runtime dependencies. Install and setup are in the README.

### Added

- **Five parent tools:** `subagents_spawn`, `subagents_wait`, `subagents_check`, `subagents_cancel` and `subagents_list`.
- **Verified endings:** a run is `done` only when the supervisor's own check passes. Other endings: `unverified`, `blocked`, `failed`, `cancelled`, `timed_out`, `crashed` and `interrupted`.
- **Scope enforcement:** a child may change only the paths it was given.
- **Containment:** children and checks run under bwrap; checks get no network and no home directory, under memory and task limits.
- **Request budgets and deadlines:** a warning, a forced finish, then a hard stop; first-response, idle, tool and wall deadlines.
- **Crash recovery:** a hash-chained, append-only journal; results are delivered once and survive reloads; resume after unchecked edits.
- **Live-run limit:** one live child per 1.5 GiB of memory (1 to 8), started only while available memory is above 15%; extra spawns queue.
- **Viewer panes (opt-in):** a read-only viewer per run in herdr, tmux, zellij or Ghostty. It closes on success and stays open on failure.

### Known results

- Live trial (ticket 13, 80 task pairs): false `done` 0/80 and completion 80/80 in both arms; the parent's peak context was 16.2% lower with delegation, short of the 20% target.
