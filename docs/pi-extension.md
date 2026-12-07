# Using supervised runs from pi

The extension registers `subagents_spawn`, `subagents_wait`, `subagents_check`, `subagents_cancel`, and `subagents_list` in the parent pi session. Spawn returns after durable acceptance. End the current turn after spawning; the extension sends completed runs together when pi is idle. Do not sleep or poll. Use `subagents_wait` when a specific result is needed before continuing.

## User configuration

Create `$PI_CODING_AGENT_DIR/subagents.json` (normally under `~/.pi/agent`) with one or more agents and named checks:

```json
{
  "agents": {
    "writer": { "model": "provider/model", "tools": ["read", "write", "edit"] }
  },
  "checks": {
    "verify": { "command": ["npm", "run", "verify"], "timeoutMs": 120000 }
  },
  "defaultCheck": "verify"
}
```

The parent can choose a configured check with `checkName`. When omitted, `defaultCheck` is used when present. A check supplied directly by the parent model is labelled **custom** in the spawn result. The supervisor runs the check and decides the verdict.

Project-local `.pi/subagents.json` uses the same shape and is merged over user configuration only when pi reports the project as trusted. Untrusted project configuration is ignored.

## Parent settings

These keys are read from user configuration only; project-local `.pi/subagents.json` cannot set them.

```json
{
  "holdOpen": true,
  "panes": { "enabled": true, "backend": "auto", "max": 4 },
  "limits": { "maxLive": 4, "memoryFloor": 0.15, "queueTimeoutMs": 600000 }
}
```

`holdOpen` (default `false`): before the parent settles with nothing to deliver, it waits for its active runs. Use it for print mode (`-p`), which exits on settle.

### Viewer panes

`panes` opens one read-only viewer pane per run in the terminal pi runs in. Panes are off by default.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Turns viewer panes on. |
| `backend` | `"auto"` | `"herdr"`, `"tmux"`, `"zellij"`, `"ghostty"` or `"auto"`. Auto picks the innermost terminal: the nearest ancestor process that is a herdr core, tmux server, zellij or Ghostty, as long as its variable is set. If no ancestor is one, the variables decide in this order: herdr (`$HC_TERMINAL_SOCKET`), then tmux (`$TMUX`), then zellij (`$ZELLIJ`), then Ghostty (`$TERM_PROGRAM=ghostty`). |
| `max` | `4` | Most viewers open at once. Later runs stay headless. |

zellij viewers are named panes in one `subagents` tab of the session pi runs in (`$ZELLIJ_SESSION_NAME`). A named backend that is not present (no `$HC_TERMINAL_SOCKET`, no `$TMUX`, no `$ZELLIJ_SESSION_NAME`, or for Ghostty neither `$DISPLAY` nor `$WAYLAND_DISPLAY`) leaves runs headless.

A failed run keeps its viewer. When pi starts, kept viewers of runs that have ended are removed: runs of this session, and runs whose ending is in another session's event log under the same agent dir. A run still live in another session keeps its viewer. If another session crashed, its viewers stay until that session is opened again.

Ghostty on Linux has no pane API and no way to close a window from outside, so each viewer opens in its own window (`ghostty --gtk-single-instance=false -e <viewer> --wait-key`), a separate Ghostty process that never joins your open Ghostty. The window gets only the display, the XDG dirs, `PATH` and `HOME`. A run that ends `done` or `unverified` closes its window, because the viewer exits; any other ending leaves the window open until you press a key in it. The next supervisor start can't remove those windows. In each case nothing errors; the supervisor journals one note.

A queued run gets its viewer when it starts, so the cap counts only live runs.

The viewer shows the agent name, the scope as a count (`scope: N paths` or `whole root`), request and token counters, elapsed time, and one line per tool call with the tool name only. When the run ends it shows the ending state and its reason; when the check did not pass it shows `check failed — see subagents_check` instead of the output, which the event log never holds.

- A `done` or `unverified` run closes its pane.
- Any other ending (`blocked`, `failed`, `cancelled`, `timed_out`, `crashed`, `interrupted`) keeps the pane open with the final state on screen, so you can read why. Kept panes are removed the next time the supervisor starts.

The viewer only tails the run's event log. It never reads the private assignment file and holds no handle to the child. The event log never holds task text, scope paths or edit paths.

### Live-run limit

`limits` caps how many child runs are live at once. Spawns past the limit wait in a queue and start in order.

| Key | Default | Meaning |
| --- | --- | --- |
| `maxLive` | one per 1.5 GiB of total memory, at least 1, at most 8 | Most runs live at once. |
| `memoryFloor` | `0.15` | A run starts only while available memory is above this fraction of the total. |
| `queueTimeoutMs` | none (waits as long as it takes) | A run that waits in the queue this long ends `cancelled`, with a reason that says so. |

These are parent settings. The per-spawn `limits` argument of `subagents_spawn` (deadlines and request budget) is separate.

While a run waits, `subagents_check` and `subagents_list` report `state: "queued"` and `queuePosition` (1 is next to start). `subagents_wait` keeps waiting, since a queued run has not ended, and `subagents_cancel` removes it from the queue with the ending `cancelled`. The position leaves the snapshot when the run starts. Deadlines start when the run starts; queue time does not count. A run still queued when the supervisor stops is not started after a restart: it ends `failed` with the reason "the supervisor restarted while this run was queued; spawn it again", because the journal keeps only the redacted assignment.

## Session state and results

Each pi session has a separate supervisor state directory under `$PI_CODING_AGENT_DIR/subagents/<session-id>` and its own supervisor lock and live-run limit (see `limits` under Parent settings). Forked sessions use their new session id and start without inherited runs. Pi session shutdown closes the supervisor and cancels active children.

`subagents_wait` consumes each result once. Delivery state is durable across extension reloads. If a crash leaves delivery uncertain, the same run id is resent with `duplicate: true`. Child usage is reported as not counted in parent totals because pi does not expose a supported way to add it from this extension.

Automatic result turns stop after three; a new user message resets the limit. When the limit is reached, pi gets a notification and results remain available through `subagents_wait`.
