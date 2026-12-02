// A private tmux server on a socket in a temp directory. It never sees the user's tmux: every call names the socket
// with -S, and no call inherits $TMUX or $TMUX_PANE.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { until } from "./lab.ts";

export interface PrivateTmux {
  socket: string;
  /** What a parent running inside this server sees: what detection is given instead of process.env. */
  environment: Record<string, string>;
  /** Every pane on the server. `run` is the pane's run tag, "" when it has none. */
  panes(): { id: string; window: string; run: string; pid: number }[];
  tmux(...args: string[]): string;
}

/** The pane option this test expects the supervisor to tag a viewer pane with (ticket 15, decision 5). */
export const RUN_TAG = "@pi-subagents-run";

/** Every tmux call and the teardown wait are bounded, so a broken server fails a test fast instead of holding it. */
const CALL_MS = 5_000;
const TEARDOWN_MS = 10_000;

const cleanEnvironment = (): Record<string, string> => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir() });

export function startPrivateTmux(t: TestContext): PrivateTmux {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-tmux-")));
  const socket = path.join(dir, "sock");
  const tmux = (...args: string[]): string =>
    execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { env: cleanEnvironment(), encoding: "utf8", timeout: CALL_MS, killSignal: "SIGKILL" });
  tmux("new-session", "-d", "-s", "parent", "-n", "parent", "-x", "200", "-y", "60", "cat");
  const [serverPid = "", sessionId = ""] = tmux("display-message", "-p", "-t", "parent", "#{pid} #{session_id}").trim().split(" ");
  const panes = () => tmux("list-panes", "-a", "-F", `#{pane_id}|#{window_name}|#{${RUN_TAG}}|#{pane_pid}`)
    .split("\n").filter(Boolean).map((line) => {
      const [id = "", window = "", run = "", pid = ""] = line.split("|");
      return { id, window, run, pid: Number(pid) };
    });
  t.after(async () => {
    // Bounded by TEARDOWN_MS: the server and pane pids are polled, never waited on without a deadline.
    let pids: number[] = [];
    try { pids = panes().map((pane) => pane.pid); tmux("kill-server"); } catch { /* the server is already gone */ }
    // Only real pids: kill(0, 0) probes our own process group and always succeeds, so a pid tmux reports as 0 (a pane
    // whose process is gone) would keep this wait alive until its deadline, and a failed hook skips every later one.
    const alive = (pid: number) => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    try {
      await until(() => ![Number(serverPid), ...pids].some(alive), "private tmux server to exit", TEARDOWN_MS);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  return {
    socket, panes, tmux,
    environment: { TMUX: `${socket},${serverPid},${sessionId.replace("$", "")}` },
  };
}
