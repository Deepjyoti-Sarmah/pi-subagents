// Viewer panes: watch only. Nothing here can change a run; every failure becomes one journal note.
import type { PaneBackend, PaneOutcome } from "../../ports/panes.ts";
import type { RunId } from "../../schema/run-id.ts";
import type { RunSnapshot } from "../../schema/run-snapshot.ts";

export const PANE_BACKENDS = ["herdr", "tmux", "zellij", "ghostty"] as const;
export type PaneBackendName = (typeof PANE_BACKENDS)[number];

/** The process names each backend's own process has, so an ancestor can be told apart from an inherited variable. */
const ANCESTOR_NAMES: Readonly<Record<string, PaneBackendName>> = { "herdr-core": "herdr", "tmux: server": "tmux", zellij: "zellij", ghostty: "ghostty" };

/** Whether the variables a backend needs are set; an ancestor without them cannot be reached. */
function present(name: PaneBackendName, environment: Readonly<Record<string, string | undefined>>): boolean {
  switch (name) {
    case "herdr": return Boolean(environment.HC_TERMINAL_SOCKET);
    case "tmux": return Boolean(environment.TMUX);
    case "zellij": return Boolean(environment.ZELLIJ);
    case "ghostty": return environment.TERM_PROGRAM === "ghostty";
  }
}

/**
 * The innermost terminal wins (ticket 15, decision 6, amended 2026-12-07). Variables are inherited, so tmux started in
 * herdr still has $HC_TERMINAL_SOCKET: the nearest ancestor process that is a backend decides. Only when no ancestor is
 * one (or the ancestry is unknown) does the variable order herdr, tmux, zellij, Ghostty decide.
 */
export function detectPaneBackend(
  environment: Readonly<Record<string, string | undefined>>,
  ancestry: readonly string[] = [],
): PaneBackendName | null {
  for (const comm of ancestry) {
    const name = ANCESTOR_NAMES[comm];
    if (name !== undefined && present(name, environment)) return name;
  }
  for (const name of PANE_BACKENDS) if (present(name, environment)) return name;
  return null;
}

/** A done or unverified run closes its viewer; any other ending keeps it, so the user can read why (decision 7). */
export function closesViewer(state: RunSnapshot["state"]): boolean {
  switch (state) {
    case "done": case "unverified": return true;
    case "queued": case "starting": case "running": case "judging":
    case "blocked": case "failed": case "cancelled": case "timed_out": case "crashed": case "interrupted": return false;
  }
}

export interface ViewerPanes {
  /** Opens a viewer for a run that has just been accepted, unless the cap is reached. */
  started(run: RunId, viewer: readonly string[]): void;
  /** Closes or keeps the run's viewer. */
  ended(run: RunId, state: RunSnapshot["state"]): void;
  /** Removes kept viewers of the given finished runs. */
  sweep(finished: ReadonlySet<RunId>): Promise<void>;
  status(): { backend: string | null; open: number; headless: number };
  /** Resolves once every backend call so far has settled. */
  idle(): Promise<void>;
}

export function createViewerPanes(
  backend: PaneBackend | null,
  max: number,
  note: (run: RunId | undefined, reason: string) => Promise<void>,
): ViewerPanes {
  const open = new Set<RunId>();
  const headless = new Set<RunId>();
  /** Runs whose viewer failed to open: noted once, never closed. */
  const unopened = new Set<RunId>();
  // One call at a time: two splits at once race for the same window.
  let tail: Promise<void> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => { tail = tail.then(work).catch(() => {}); };
  const noteFailure = async (run: RunId | undefined, outcome: PaneOutcome) => {
    if (outcome.kind === "failed") await note(run, outcome.reason);
  };
  return {
    started(run, viewer) {
      if (backend === null) return;
      if (open.size >= max) { headless.add(run); return; }
      open.add(run);
      enqueue(async () => {
        const outcome = await backend.open(run, viewer);
        if (outcome.kind === "failed") unopened.add(run);
        await noteFailure(run, outcome);
      });
    },
    ended(run, state) {
      headless.delete(run);
      if (backend === null || !open.delete(run)) return;
      if (!closesViewer(state)) { enqueue(async () => void unopened.delete(run)); return; }
      enqueue(async () => {
        if (!unopened.delete(run)) await noteFailure(run, await backend.close(run));
      });
    },
    async sweep(finished) {
      if (backend === null) return;
      const listed = await backend.list();
      if (listed.kind === "failed") return note(undefined, listed.reason);
      for (const run of listed.runs) if (finished.has(run)) await noteFailure(run, await backend.close(run));
    },
    status: () => ({ backend: backend?.name ?? null, open: open.size, headless: headless.size }),
    idle: () => tail,
  };
}
