// Viewer panes in zellij: one pane per run, named with the run id, tiled in one `subagents` tab of the parent's session.
import { execFile } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PaneBackend, PaneOutcome } from "../../ports/panes.ts";
import { RunId } from "../../schema/run-id.ts";

const TAB = "subagents";
const CALL_MS = 5_000;

const Listing = Type.Array(Type.Object({ id: Type.Number(), is_plugin: Type.Boolean(), title: Type.String(), tab_id: Type.Number(), tab_name: Type.String() }));

type Called = { ok: true; output: string } | { ok: false; reason: string };
type Pane = { id: string; title: string; tab: number; tabName: string };
type Found = { ok: true; panes: Pane[] } | { ok: false; reason: string };

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * Every call names `session` with -s. `environment` holds only what finds that session's socket (ZELLIJ_SOCKET_DIR,
 * XDG_RUNTIME_DIR, TMPDIR when the parent has them) plus PATH and HOME, so no call reaches another zellij.
 */
export function createZellijPanes(session: string, environment: Readonly<Record<string, string>>): PaneBackend {
  const zellij = (...args: string[]) => new Promise<Called>((resolve) => {
    execFile("zellij", ["-s", session, ...args], { env: environment, timeout: CALL_MS, killSignal: "SIGKILL", encoding: "utf8" }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, reason: `zellij ${args.slice(0, 2).join(" ")}: ${stderr.trim() || error.message}` } : { ok: true, output: stdout });
    });
  });

  /** Terminal panes only: plugins (bars, menus) are never a viewer. */
  async function panes(): Promise<Found> {
    const called = await zellij("action", "list-panes", "--json", "--all");
    if (!called.ok) return called;
    const rows = parsed(called.output);
    if (!Value.Check(Listing, rows)) return { ok: false, reason: "zellij list-panes: unexpected output" };
    return { ok: true, panes: rows.filter((row) => !row.is_plugin).map((row) => ({ id: `terminal_${row.id}`, title: row.title, tab: row.tab_id, tabName: row.tab_name })) };
  }

  async function closeByTitle(run: RunId): Promise<PaneOutcome> {
    const found = await panes();
    if (!found.ok) return { kind: "failed", reason: found.reason };
    const mine = found.panes.filter((pane) => pane.title === run);
    // close-pane succeeds for a pane that does not exist, so a missing viewer is caught here.
    if (mine.length === 0) return { kind: "failed", reason: "the viewer pane was already gone" };
    for (const pane of mine) {
      const closed = await zellij("action", "close-pane", "--pane-id", pane.id);
      if (!closed.ok) return { kind: "failed", reason: closed.reason };
    }
    return { kind: "done" };
  }

  async function openOne(run: RunId, viewer: readonly string[]): Promise<PaneOutcome> {
    const found = await panes();
    if (!found.ok) return { kind: "failed", reason: found.reason };
    const tab = found.panes.find((pane) => pane.tabName === TAB)?.tab;
    if (tab !== undefined) {
      const made = await zellij("run", "--no-focus", "--tab-id", String(tab), "--name", run, "--", ...viewer);
      return made.ok ? { kind: "done" } : { kind: "failed", reason: made.reason };
    }
    // A new tab's first pane runs the viewer but takes the command as its title, so it is renamed to the run id.
    const made = await zellij("action", "new-tab", "--name", TAB, "--no-focus", "--", ...viewer);
    if (!made.ok) return { kind: "failed", reason: made.reason };
    const tabId = Number(made.output.trim());
    const after = await panes();
    if (!after.ok) return { kind: "failed", reason: after.reason };
    const first = after.panes.filter((pane) => pane.tab === tabId && pane.tabName === TAB);
    if (first.length !== 1 || first[0] === undefined) return { kind: "failed", reason: `zellij new-tab: expected one pane in tab ${made.output.trim()}, found ${first.length}` };
    const renamed = await zellij("action", "rename-pane", "--pane-id", first[0].id, run);
    if (renamed.ok) return { kind: "done" };
    await zellij("action", "close-pane", "--pane-id", first[0].id);
    return { kind: "failed", reason: renamed.reason };
  }

  // Opens one at a time: two at once could each make a subagents tab.
  let opening: Promise<unknown> = Promise.resolve();
  return {
    name: "zellij",
    async open(run, viewer): Promise<PaneOutcome> {
      const outcome = opening.then(() => openOne(run, viewer));
      opening = outcome;
      const result = await outcome;
      // A call that timed out may still have made the pane: best effort, close whatever carries this run's name.
      if (result.kind === "failed") await closeByTitle(run);
      return result;
    },
    close: closeByTitle,
    async list() {
      const found = await panes();
      if (!found.ok) return { kind: "failed", reason: found.reason };
      return { kind: "listed", runs: found.panes.map((pane) => pane.title).filter((title) => Value.Check(RunId, title)).map((title) => Value.Parse(RunId, title)) };
    },
  };
}
