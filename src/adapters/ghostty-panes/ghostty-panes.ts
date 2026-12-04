// Viewer windows in Ghostty (ticket 16): on Linux there is no pane API and no way to close a window from outside, so each
// run gets its own `ghostty -e <viewer>` window. The viewer exits on success, which closes the window; on failure it
// waits for a key press (ticket 15, decisions 5 and 7).
import { spawn, type ChildProcess } from "node:child_process";
import type { PaneBackend, PaneOutcome } from "../../ports/panes.ts";
import type { RunId } from "../../schema/run-id.ts";

/**
 * `environment` is all a window gets: the display (DISPLAY / WAYLAND_DISPLAY), XDG dirs, PATH and HOME.
 * `--gtk-single-instance=false` starts a new Ghostty process for each window, so the window is never handed to the
 * user's running Ghostty, and the process we hold is the window.
 */
export function createGhosttyPanes(environment: Readonly<Record<string, string>>): PaneBackend {
  /** Windows this process opened and has not closed. Windows from an earlier supervisor are not ours to see. */
  const windows = new Map<RunId, ChildProcess>();
  return {
    name: "ghostty",
    open(run, viewer): Promise<PaneOutcome> {
      const { promise, resolve } = Promise.withResolvers<PaneOutcome>();
      const child = spawn("ghostty", ["--gtk-single-instance=false", `--title=pi-subagents sa-${run.slice(0, 8)}`, "-e", ...viewer], {
        env: environment, detached: true, stdio: "ignore",
      });
      child.once("error", (error) => resolve({ kind: "failed", reason: `ghostty: ${error.message}` }));
      child.once("spawn", () => {
        windows.set(run, child);
        child.unref(); // a kept window outlives the parent
        resolve({ kind: "done" });
      });
      return promise;
    },
    async close(run) {
      // The viewer closes its own window when the run ends done or unverified; nothing can close it from here.
      if (!windows.delete(run)) return { kind: "failed", reason: "no Ghostty window was opened for this run" };
      return { kind: "done" };
    },
    async list() {
      const up = [...windows].filter(([, child]) => child.exitCode === null && child.signalCode === null);
      return { kind: "listed", runs: up.map(([run]) => run) };
    },
  };
}
