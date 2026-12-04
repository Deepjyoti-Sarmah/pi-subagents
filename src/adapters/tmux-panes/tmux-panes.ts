// Viewer panes in tmux: one `subagents` window per session, its panes tiled, each tagged with its run id.
import { execFile } from "node:child_process";
import { Value } from "typebox/value";
import type { PaneBackend, PaneOutcome } from "../../ports/panes.ts";
import { RunId } from "../../schema/run-id.ts";

const WINDOW = "subagents";
const TAG = "@pi-subagents-run";
const CALL_MS = 5_000;

/**
 * `socket` and `session` come from the parent's $TMUX ("<socket>,<server pid>,<session number>"). Every call names the
 * socket and gets only PATH and HOME, so no call can reach a server through an inherited $TMUX.
 */
export function createTmuxPanes(socket: string, session: string, environment: Readonly<Record<string, string>>): PaneBackend {
  const tmux = (...args: string[]) => new Promise<{ ok: true; output: string } | { ok: false; reason: string }>((resolve) => {
    execFile("tmux", ["-S", socket, ...args], { env: environment, timeout: CALL_MS, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, reason: `tmux ${args[0] ?? ""}: ${stderr.trim() || error.message}` } : { ok: true, output: stdout });
    });
  });
  const target = `$${session}`;

  async function findPane(run: RunId): Promise<{ ok: true; pane: string | null } | { ok: false; reason: string }> {
    const listed = await tmux("list-panes", "-a", "-F", `#{pane_id}|#{${TAG}}`);
    if (!listed.ok) return listed;
    const line = listed.output.split("\n").find((item) => item.split("|")[1] === run);
    return { ok: true, pane: line?.split("|")[0] ?? null };
  }

  return {
    name: "tmux",
    async open(run, viewer): Promise<PaneOutcome> {
      const windows = await tmux("list-windows", "-t", target, "-F", "#{window_id}|#{window_name}");
      if (!windows.ok) return { kind: "failed", reason: windows.reason };
      const window = windows.output.split("\n").find((line) => line.split("|")[1] === WINDOW)?.split("|")[0];
      const made = window === undefined
        ? await tmux("new-window", "-d", "-n", WINDOW, "-t", `${target}:`, "-P", "-F", "#{pane_id}", "--", ...viewer)
        : await tmux("split-window", "-d", "-t", window, "-P", "-F", "#{pane_id}", "--", ...viewer);
      if (!made.ok) return { kind: "failed", reason: made.reason };
      const pane = made.output.trim();
      // Tile before tagging, so a tagged pane is one already in place.
      const tiled = await tmux("select-layout", "-t", pane, "tiled");
      const tagged = tiled.ok ? await tmux("set-option", "-p", "-t", pane, TAG, run) : tiled;
      if (tagged.ok) return { kind: "done" };
      // An untagged pane is one no close or sweep can find: it goes now, by its id.
      await tmux("kill-pane", "-t", pane);
      return { kind: "failed", reason: tagged.reason };
    },
    async close(run): Promise<PaneOutcome> {
      const found = await findPane(run);
      if (!found.ok) return { kind: "failed", reason: found.reason };
      if (found.pane === null) return { kind: "failed", reason: "the viewer pane was already gone" };
      const window = await tmux("display-message", "-p", "-t", found.pane, "#{window_id}");
      const killed = await tmux("kill-pane", "-t", found.pane);
      if (!killed.ok) return { kind: "failed", reason: killed.reason };
      // The window is gone with its last pane; then there is nothing to tile.
      if (window.ok) await tmux("select-layout", "-t", window.output.trim(), "tiled");
      return { kind: "done" };
    },
    async list() {
      const listed = await tmux("list-panes", "-a", "-F", `#{${TAG}}`);
      if (!listed.ok) return { kind: "failed", reason: listed.reason };
      return { kind: "listed", runs: listed.output.split("\n").filter((tag) => Value.Check(RunId, tag)).map((tag) => Value.Parse(RunId, tag)) };
    },
  };
}
