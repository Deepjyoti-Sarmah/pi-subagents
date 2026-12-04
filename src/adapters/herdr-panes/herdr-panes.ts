// Viewer panes in herdr: one background `hc` terminal per run, named sa-<short id> and labelled with the run id.
import { execFile } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { PaneBackend, PaneOutcome } from "../../ports/panes.ts";
import { RunId } from "../../schema/run-id.ts";

const LABEL = "pi-subagents";
const CALL_MS = 5_000;

const Listing = Type.Object({ terminals: Type.Array(Type.Object({ address: Type.String(), state: Type.String() })) });
const Terminal = Type.Object({ labels: Type.Optional(Type.Record(Type.String(), Type.String())) });

type Called = { ok: true; output: string } | { ok: false; reason: string };
type Found = { ok: true; rows: { address: string; state: string; run: string }[] } | { ok: false; reason: string };

function parsed(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/**
 * `environment` names the core with HC_SOCKET (from the parent's $HC_TERMINAL_SOCKET) and, through HC_TERMINAL_ID,
 * the parent terminal the viewers are parented under. Nothing else is inherited, so no call reaches another core.
 */
export function createHerdrPanes(environment: Readonly<Record<string, string>>): PaneBackend {
  const hc = (...args: string[]) => new Promise<Called>((resolve) => {
    execFile("hc", args, { env: environment, timeout: CALL_MS, killSignal: "SIGKILL", encoding: "utf8" }, (error, stdout, stderr) => {
      resolve(error ? { ok: false, reason: `hc ${args[0] ?? ""}: ${stderr.trim() || error.message}` } : { ok: true, output: stdout });
    });
  });

  /** Terminals carrying a run label, finished ones too: a viewer may have exited on its own. */
  async function find(run?: RunId): Promise<Found> {
    // `hc ls` shows no labels and cannot match "any value", so without a run each terminal is asked for its label.
    const called = await hc("ls", "--all", "--json", ...(run === undefined ? [] : ["--label", `${LABEL}=${run}`]));
    if (!called.ok) return called;
    const listing = parsed(called.output);
    if (!Value.Check(Listing, listing)) return { ok: false, reason: "hc ls: unexpected output" };
    const rows: { address: string; state: string; run: string }[] = [];
    for (const row of listing.terminals) {
      if (run !== undefined) { rows.push({ ...row, run }); continue; }
      const got = await hc("get", row.address, "--json");
      if (!got.ok) continue; // removed meanwhile
      const terminal = parsed(got.output);
      const tag = Value.Check(Terminal, terminal) ? terminal.labels?.[LABEL] : undefined;
      if (tag !== undefined) rows.push({ ...row, run: tag });
    }
    return { ok: true, rows };
  }

  async function removeByLabel(run: RunId): Promise<PaneOutcome> {
    const found = await find(run);
    if (!found.ok) return { kind: "failed", reason: found.reason };
    if (found.rows.length === 0) return { kind: "failed", reason: "the viewer terminal was already gone" };
    for (const row of found.rows) {
      if (row.state === "live") {
        const killed = await hc("kill", row.address, "--json");
        if (!killed.ok) return { kind: "failed", reason: killed.reason };
      }
      const removed = await hc("rm", row.address, "--json");
      if (!removed.ok) return { kind: "failed", reason: removed.reason };
    }
    return { kind: "done" };
  }

  return {
    name: "herdr",
    async open(run, viewer): Promise<PaneOutcome> {
      // Whether a viewer is kept is known only when its run ends (decision 7), so every viewer outlives the parent's program.
      const made = await hc("run", "--bg", "--json", "--name", `sa-${run.slice(0, 8)}`, "--label", `${LABEL}=${run}`,
        "--no-notify", "--outlive-parent", "--", ...viewer);
      if (made.ok) return { kind: "done" };
      // A call that timed out may still have made the terminal: best effort, remove whatever carries this run's label.
      await removeByLabel(run);
      return { kind: "failed", reason: made.reason };
    },
    close: removeByLabel,
    async list() {
      const found = await find();
      if (!found.ok) return { kind: "failed", reason: found.reason };
      return { kind: "listed", runs: found.rows.map((row) => row.run).filter((tag) => Value.Check(RunId, tag)).map((tag) => Value.Parse(RunId, tag)) };
    },
  };
}
