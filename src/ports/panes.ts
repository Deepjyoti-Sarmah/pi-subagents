import type { RunId } from "../schema/run-id.ts";

/** What a backend call came to. A failure is expected (the terminal went away, a pane was closed by hand) and is noted, never thrown. */
export type PaneOutcome = { kind: "done" } | { kind: "failed"; reason: string };

/** A terminal that can show one read-only viewer per run, tagged with the run's id. */
export interface PaneBackend {
  readonly name: string;
  /** Starts `viewer` in a new pane tagged with `run`. */
  open(run: RunId, viewer: readonly string[]): Promise<PaneOutcome>;
  /** Closes the pane tagged with `run`; fails when there is none. */
  close(run: RunId): Promise<PaneOutcome>;
  /** The runs whose tagged panes are open, or a failure. */
  list(): Promise<{ kind: "listed"; runs: RunId[] } | { kind: "failed"; reason: string }>;
}
