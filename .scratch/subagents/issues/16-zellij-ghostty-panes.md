# 16: zellij and Ghostty viewer backends

**What to build:** the two backends that ticket 15 (decision 10) deferred, using the same `PaneBackend` port and the same viewer process.

**Blocked by:** 15 (port, viewer, wiring)

**Status:** Ghostty built (owner OK to test with real windows, 2026-12-04); zellij not started.

## Tasks

- [x] Ghostty: `ghostty --gtk-single-instance=false -e <viewer> --wait-key`, one window per run, tested against real Ghostty with a private HOME/XDG config (test/ghostty-panes.test.ts)
- [ ] zellij (not installed)

## Notes

- **zellij:** a tiled layout through `zellij action` / `zellij run`, detected by `$ZELLIJ`. It is not installed on the owner's machine. Testing needs a real zellij server isolated the same way as the herdr proof (private runtime dir, `env -i`); if it can't be isolated, ask the owner.
- **Ghostty:** `ghostty -e <viewer>` opens a new window. The viewer exits on success, which closes the window, and on failure waits for a key press. There is no external close. Tests would open real desktop windows, so the owner must decide how to test it (for example, a manual check only) before work starts.
- No skips and no fakes of our own modules (TESTING.md).
