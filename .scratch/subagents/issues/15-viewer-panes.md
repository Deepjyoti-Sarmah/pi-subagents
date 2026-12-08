# 15: Viewer panes for subagents

**What to build:** When enabled, each child run gets a terminal pane or window that shows a live, read-only view of the run. The view closes when the run succeeds and stays open when it fails. Backends: herdr, tmux, zellij and Ghostty, behind one interface.

**Blocked by:** none (independent of 13/14)

**Status:** done (2026-12-08), signed off by the owner. Built (merged cf5e0d9 tmux, d20fc4a viewer, b601c17 herdr, 4e44171 fixes). Manual checks done in tmux, zellij, herdr and Ghostty (2026-12-08). zellij built in ticket 16 (2026-12-05).

## Decisions (owner, 2026-12-03)

1. **Watch only.** A pane runs a *viewer* process that tails the run's event log. It holds no handle to the child and cannot send it input. The supervisor still owns the process, containment, checks and endings.
2. **Panes never affect a run.** If opening or closing a pane fails, the backend dies or someone closes a pane by hand, the supervisor journals one note and carries on. Nothing reopens, and the run's ending never changes.
3. **Opt-in.** Panes are off by default. Settings: `panes: { enabled: false, backend: "auto", max: 4 }`, in the supervisor options and in the pi settings. A per-spawn `pane: false` opts one run out. With no usable backend, runs stay headless and nothing errors.
4. **Cap.** At most `max` viewers (default 4) are open at once. Runs beyond the cap stay headless, and the parent sees a count of them.
5. **Pluggable backends from day one, all four shipped:**
   - **herdr:** `hc run --bg --name sa-<short id> --label pi-subagents=<run> --no-notify -- <viewer>`. **`--no-notify` is required**: without it, herdr types notes into the parent terminal, which is the parent agent's input. A kept viewer is started with `--outlive-parent`. Close with `hc kill` then `hc rm`. List with `hc ls --label pi-subagents=…`. Layout is left to herdr-app, and viewers are parented under the parent terminal.
   - **tmux:** child panes are tiled in one `subagents` window (`split-window`, `select-layout tiled`, `kill-pane`). Panes are tagged with a pane option holding the run id.
   - **zellij:** the same tiled layout, through `zellij action` / `zellij run`.
   - **Ghostty:** on Linux there is no pane API and no way to close a window from outside, so `ghostty -e <viewer>` opens a new window. The viewer exits on success, which closes the window, and on failure waits for a key press. libghostty (an embedding library) is not used.
6. **Detection: the innermost backend wins.** When `backend: "auto"`, the order is herdr (`$HC_TERMINAL_SOCKET`), then tmux (`$TMUX`), then zellij (`$ZELLIJ`), then Ghostty (`$TERM_PROGRAM=ghostty`). A named backend overrides detection. If the named backend is missing, runs stay headless and the supervisor journals one note.
7. **Closing:** a run ending `done` or `unverified` closes its viewer. `failed`, `blocked`, `timed_out`, `crashed` and `cancelled` keep it open. A kept viewer stays until the user closes it or the next supervisor start removes kept viewers of finished runs that carry its label. Ghostty windows are the exception: they can't be closed from outside, so they stay until the user dismisses them.
8. **Viewer content:**
   - **Header:** the agent name, the first line of the task (redacted the same way as logs), the scope, and live counters (requests, tokens, elapsed time). At the end it adds the ending in color, its reason, and the check output on failure.
   - **Body:** one line per tool call or edit.
   - The viewer reads only the event log. It never reads the private assignment file.
9. ~~**Testing:** one backend contract suite (open, close, keep, list by label, lost pane, cap) runs against a fake backend and against a headless tmux server in CI. herdr, zellij and Ghostty run the same suite but skip when their tool is not installed. herdr is checked on the owner's machine. No model calls are needed: children come from fakePi.~~ Superseded by 10.
10. **Testing, amended (owner, 2026-12-03):** TESTING.md forbids skips and fake versions of our own modules, so each adapter is tested only against its real tool, isolated. Stage 1: tmux on a private socket (`tmux -S <temp>/sock`). herdr follows once a private `hc` server is shown, with a control, to be isolated from the owner's running herdr (dropped otherwise). zellij (not installed) and Ghostty (it would open desktop windows) move to a follow-up ticket.

**Decision 6, amended (owner, 2026-12-07):** the variables are inherited, so tmux started inside herdr still has `$HC_TERMINAL_SOCKET`, and the old order picked herdr. Now the nearest ancestor process that is a backend (`herdr-core`, `tmux: server`, `zellij`, `ghostty`, read from `/proc`) wins, if its variable is set. The variable order is the fallback when no ancestor matches. Found in the owner's tmux manual check.

**Decision 7, amended (owner, 2026-12-07):** each pi session has its own state dir, so a new session never swept a viewer kept by an earlier one. The startup sweep now also removes kept viewers of runs whose ending is in another session's event log under the same agent dir. A run that is still live elsewhere has no ending and is left alone. A crashed session's viewers stay until that session is opened again. Found in the same tmux manual check.

Proof for both amendments: `test/panes.test.ts` ("auto detection picks the innermost terminal…", "…runs that ended in another session") and `test/extension.test.ts` ("a new session's start removes a viewer another session kept…"). Green 1469, and 1473 after the log parse was typed. Mutants killed: detection ignores ancestry 1470, sweep ignores other sessions' logs 1471, any logged run counts as ended 1472 (1474 on the typed parse).

## Out of scope

- Taking over a child, or typing into it.
- herdr's remote machines (`--on`).
- A summary line in the parent's own pane.
- ~~Viewers for resumed runs.~~ Done, see decision 12.

## Tasks

- [x] `PaneBackend` port; tests through S1 against real tmux on a private socket
- [x] viewer process (event-log tail, header, body, success/failure exit behavior)
- [x] supervisor wiring: settings, detection, cap, open on start, close/keep on ending, journal notes, sweep on start
- [x] tmux adapter (CI) (no CI in the repo; runs in `npm test`)
- [x] herdr: prove a private hc server is isolated (with a control), then build the adapter (`--no-notify` checked by a test)
- [x] (follow-up ticket) zellij and Ghostty adapters (moved to ticket 16: Ghostty done (5da035a), zellij done 2026-12-05)
- [x] manual check on each installed backend (tmux done 2026-12-07: open, live view, close on done, keep on failed, same-session sweep all passed; it found the two bugs fixed under decisions 6 and 7 amended. zellij done 2026-12-08, see ticket 16. herdr done 2026-12-08: real pi and codex inside a private hc core; the viewer `sa-<id>` opened parented under pi with label `pi-subagents=<run>`, showed the header, counters and tool lines, closed and was removed on done (hello.txt written); on a failed check it stayed (`die_with_parent: false`) showing `failed · the check failed` and `check failed — see subagents_check`; it outlived its pi, and a new session's startup sweep removed it; no herdr notes reached pi's input; control: the real `/run/user/1000/herdr-core/` was unchanged)
- [x] follow-up found in the herdr check: the child's bwrap binds `PI_CODING_AGENT_DIR` and then mounts `--tmpfs $TMPDIR` (`src/adapters/pi-process/start-child.ts:175`), so an agent dir under TMPDIR (e.g. `TMPDIR=/tmp`, agent dir in /tmp) is hidden and the child fails with "No API key found". Not seen with the default `~/.pi/agent`. Same risk for `writablePaths` under TMPDIR. Fixed 2026-12-08: the TMPDIR tmpfs is mounted before the binds. Tests in `test/writable-paths.test.ts` ("an agent folder under TMPDIR…", "a writable path under TMPDIR…") were red before the fix, green after. Verify: 1257 tests; the 4 known hard-link fails, plus 3 load flakes whose files pass alone.
- [x] `npm run verify` green apart from the known hard-link failures (2026-12-08, after the innermost-viewers merge: 1255 tests, 1251 pass; the only fails are the 4 known hard-link tests)

## herdr isolation proof (2026-12-03)

A private `hc` server is isolated. Recipe: short runtime dir `R=$(mktemp -d /tmp/claude-1000/hcXXXX)` (socket paths are capped at 107 bytes), temp HOME, `env -i` (never inherit `HC_TERMINAL_SOCKET`, `HC_TERMINAL_ID`, `HC_SCOPE`), inside `bwrap --unshare-pid --die-with-parent`. `hc server status` auto-starts a headless core with no GUI; `run --bg --no-notify`, `ls --label`, `kill`, `rm` and `server stop` all work. Control: the real `/run/user/1000/herdr-core/` was byte-identical before and after, and the real `hc ls --label pi-subagents=test` was empty. Test guard: assert that the resolved socket is not under `/run/user/1000/herdr-core` before the first `hc` call. Testing note delivery needs a `--parent` terminal inside the private server; `notes = false` in the temp config is the backstop. Unblocks the herdr adapter task.

## Decision 11 (owner, 2026-12-03): extend the event log

The current event log only has transitions with counters. To give the viewer what decision 8 needs, add: a start record (agent, redacted first line of the task, scope), one record per tool call (tool name, plus the path for edits), and the redacted check output on the ending record. Decision 8 is unchanged: the viewer reads only the event log. This work starts after the tmux branch merges, because both touch drive-run and the supervisor.

Amended (owner, 2026-12-03): the task line is dropped from the start record because of the ticket 01 rule that the task never stays on disk. The start record holds the agent and scope only, and the viewer header shows the agent, then `scope: …`, then the counters.

Amended again (owner, 2026-12-03): the scope paths are private under ticket 01 too, so the start record holds only their number, `scopeCount` (absent means the whole root). The header shows `scope: N paths` or `whole root`. Closed (owner, 2026-12-03): tool records drop `path` too, since an edit path can repeat a scoped name; a tool record is `{kind, tool}` and each viewer line shows the tool name only.

Amended (owner decision 2026-12-04): the check output is dropped from the event log. The ending record keeps only the outcome of a check that did not pass (`checkOutcome`) and the reason; the viewer shows `check failed — see subagents_check`. The journal and `subagents_check` keep the output as before.

## Decision 12 (owner, 2026-12-05): viewers for resumed runs

A resumed run opens a fresh viewer exactly like a new run: same cap, same close/keep rules. The crashed run's stale viewer is closed by the startup sweep before anything resumes. The old pane is never reattached. Resume itself is unchanged (ticket 04 and ticket 12 settle what can be resumed).

The existing code already did this, because `resume` goes through the same spawn path and the sweep covers every restored run. Proof in `test/panes.test.ts` ("a resumed run opens a fresh viewer after the crashed run's stale viewer is closed"): green 1466; mutants killed: resume opens no viewer 1467, sweep keeps a crashed run's viewer 1468.

## Ghostty manual check (2026-12-08)

Real Ghostty windows, opened by a private Ghostty (temporary HOME and config) from a temporary test file, with fakePi children and no model calls. Done run: its window opened and closed by itself when the run ended done (about 10 s). Failed run: its window stayed open after the run failed and the supervisor closed, and it closed on a key press (owner pressed it). Owner saw: `writer`, `scope: whole root`, `requests 4 · tokens 0 · elapsed 10s`, tool lines `write`, `finish` ×3 (the first finish, then the repair turns after the failed check), then `failed · the check failed`, `check failed — see subagents_check`, `press a key to close`. Tokens are 0 because the fake provider reports none. The temporary file was deleted afterwards.
