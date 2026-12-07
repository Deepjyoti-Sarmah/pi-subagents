# 16: zellij and Ghostty viewer backends

**What to build:** the two backends that ticket 15 (decision 10) deferred, using the same `PaneBackend` port and the same viewer process.

**Blocked by:** 15 (port, viewer, wiring)

**Status:** done. Ghostty built (owner OK to test with real windows, 2026-12-04); zellij built 2026-12-05 (zellij 0.46.1 installed to ~/.local/bin). zellij manual check done 2026-12-08.

## Tasks

- [x] Ghostty: `ghostty --gtk-single-instance=false -e <viewer> --wait-key`, one window per run, tested against real Ghostty with a private HOME/XDG config (test/ghostty-panes.test.ts)
- [x] zellij: prove a private server is isolated (with a control), then build the adapter (`src/adapters/zellij-panes/zellij-panes.ts`, test/zellij-panes.test.ts, ledger red/green 1419–1426, 6 mutants all caught)
- [x] manual check in zellij (2026-12-08, run by Claude at the owner's request): real pi with the extension and real codex calls, inside a private zellij 0.46.1 server (temp HOME, socket dir, runtime dir and TMPDIR). Passed: a `subagents` tab opens with a live viewer (agent, scope, counters, one line per tool); the viewer closes on `done`; on `failed` it stays, showing `failed · the check failed` and `check failed — see subagents_check`; a new pi session's startup sweep removes the kept viewer (cross-session sweep, ticket 15 decision 7 amended) and leaves the other panes. Note: zellij 0.46 names sockets by session id and resolves `-s <name>` through HOME, so pi must share the zellij server's HOME. That always holds in a real session; the first try failed only because the check gave pi a different HOME.

## Notes

- **zellij:** a tiled layout through `zellij action` / `zellij run`, detected by `$ZELLIJ`. It is not installed on the owner's machine. Testing needs a real zellij server isolated the same way as the herdr proof (private runtime dir, `env -i`); if it can't be isolated, ask the owner.
- **Ghostty:** `ghostty -e <viewer>` opens a new window. The viewer exits on success, which closes the window, and on failure waits for a key press. There is no external close. Tests would open real desktop windows, so the owner must decide how to test it (for example, a manual check only) before work starts.
- No skips and no fakes of our own modules (TESTING.md).

## zellij isolation proof (2026-12-05)

A private zellij server is isolated. Recipe: `R=$(mktemp -d /tmp/claude-1000/zjXXXX)`, `env -i` with `HOME=$R/home`, `XDG_RUNTIME_DIR=$R`, `ZELLIJ_SOCKET_DIR=$R/sock` and `TMPDIR=$R/tmp` (without TMPDIR zellij logs into the shared `/tmp/zellij-1000`), and a temp `config.kdl` with `show_startup_tips false` / `show_release_notes false`. The proof also ran inside `bwrap --unshare-pid --die-with-parent`. Control: `/run/user/1000/zellij` (the real socket dir) did not exist before or after any run, including the full test suite, and `/tmp/zellij-1000` holds only the log left by the first tries, before TMPDIR was set. Test guard: test/support/zellij.ts refuses a socket dir under either real location before the first call.

zellij 0.46.1 is required (0.43 has no `list-panes` and no `close-pane --pane-id`). A tab is only made while a client is attached, so the tests attach a 160x40 python pty client. Adapter: every call names the session (`-s $ZELLIJ_SESSION_NAME`) with only PATH, HOME, ZELLIJ_SOCKET_DIR, XDG_RUNTIME_DIR and TMPDIR. Viewers are named with the run id in one `subagents` tab: the first opens the tab with `new-tab -- <viewer>` and is renamed, later ones use `run --tab-id`. Opens are serialized so only one tab is made. `close-pane` exits 0 for a missing pane, so close checks `list-panes` first.
