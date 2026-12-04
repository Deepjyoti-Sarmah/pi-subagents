// A private Ghostty setup for tests (ticket 16): a temp HOME and XDG_CONFIG_HOME, so the user's Ghostty config is never
// read or written. Each window is its own Ghostty process (the backend passes --gtk-single-instance=false), so the
// user's open Ghostty windows are never touched. Windows are found by that temp HOME in /proc/<pid>/environ, and
// teardown kills only those pids: processes this test started.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { until } from "./lab.ts";

export interface PrivateGhostty {
  /** What a parent running inside Ghostty sees: what detection is given instead of process.env. */
  environment: Record<string, string>;
  /** Live Ghostty processes started with this setup's HOME, with their command lines. */
  windows(): { pid: number; argv: string[] }[];
  /** Stands in for the user dismissing a kept window: kills the window showing `run`, then waits for its viewer to go. */
  dismiss(run: string): Promise<void>;
}

const TEARDOWN_MS = 10_000;

function readOr(file: string): string {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

export function startPrivateGhostty(t: TestContext): PrivateGhostty {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-ghostty-")));
  const home = path.join(dir, "home");
  const config = path.join(dir, "config");
  fs.mkdirSync(home);
  fs.mkdirSync(config);
  const passed = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]
    .flatMap((key) => process.env[key] ? [[key, process.env[key]] as const] : []);
  const environment = {
    TERM_PROGRAM: "ghostty", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, XDG_CONFIG_HOME: config, ...Object.fromEntries(passed),
  };
  const windows = () => fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const argv = readOr(`/proc/${name}/cmdline`).split("\0").filter(Boolean);
    if (path.basename(argv[0] ?? "") !== "ghostty") return [];
    if (!readOr(`/proc/${name}/environ`).split("\0").includes(`HOME=${home}`)) return [];
    if (readOr(`/proc/${name}/stat`).replace(/^.*\) /, "").startsWith("Z")) return [];
    return [{ pid: Number(name), argv }];
  });
  t.after(async () => {
    for (const { pid } of windows()) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    try {
      await until(() => windows().length === 0, "test Ghostty windows to close", TEARDOWN_MS);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const mentioning = (run: string) => fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name))
    .some((name) => readOr(`/proc/${name}/cmdline`).split("\0").includes(run) && !readOr(`/proc/${name}/stat`).replace(/^.*\) /, "").startsWith("Z"));
  const dismiss = async (run: string) => {
    for (const { pid, argv } of windows()) {
      if (argv.includes(run)) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    await until(() => !mentioning(run), "dismissed window and its viewer to exit", TEARDOWN_MS);
  };
  return { environment, windows, dismiss };
}
