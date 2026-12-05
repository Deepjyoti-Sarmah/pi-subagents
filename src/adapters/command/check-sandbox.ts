// Ticket 06: what a contained check may reach. It runs with no network and an empty home, and,
// where the user's systemd manager can make a scope, under memory and task caps.
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

export interface CheckLimits {
  /** Memory cap for the whole check, its descendants included. Default 2 GiB. */
  memoryMaxBytes?: number;
  /** Most processes and threads the check may hold at once. Default 512. */
  tasksMax?: number;
}

export interface CheckSandboxOptions extends CheckLimits {
  /** The folder hidden behind an empty one. Default: the user's home. */
  home?: string;
  /** The systemd-run that makes the capped scope. Default: "systemd-run". */
  systemdRunPath?: string;
}

export interface CheckSandbox {
  home: string;
  /** Folders inside the home that stay visible read-only, so the check can still find node and its PATH tools. */
  exposed: readonly string[];
  /** The command prefix that runs a check in a capped scope, or null when no scope can be made. */
  scope: readonly string[] | null;
  /** Why there are no caps, when there are none. */
  scopeUnavailable?: string;
}

const DEFAULT_MEMORY = 2 * 1024 ** 3;
const DEFAULT_TASKS = 512;
/** systemd-run finds the user manager through these; they never reach the check itself. */
const MANAGER_ENV = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

const inside = (folder: string, home: string) => folder === home || folder.startsWith(home + path.sep);

export function managerEnvironment(): Record<string, string> {
  return Object.fromEntries(MANAGER_ENV.flatMap((name) => { const value = process.env[name]; return value ? [[name, value]] : []; }));
}

export function prepareCheckSandbox(options: CheckSandboxOptions, pathVariable: string | undefined): CheckSandbox {
  const home = path.resolve(options.home ?? os.homedir());
  const nodePrefix = path.dirname(path.dirname(process.execPath));
  const candidates = [nodePrefix, ...(pathVariable ?? "").split(":").filter((entry) => path.isAbsolute(entry))];
  const exposed = [...new Set(candidates.map((folder) => path.resolve(folder)))]
    .filter((folder) => inside(folder, home) && folder !== home && fs.existsSync(folder));
  const memory = options.memoryMaxBytes ?? DEFAULT_MEMORY;
  const tasks = options.tasksMax ?? DEFAULT_TASKS;
  if (!Number.isInteger(memory) || memory <= 0) throw new Error(`memoryMaxBytes must be a positive integer: ${memory}`);
  if (!Number.isInteger(tasks) || tasks <= 0) throw new Error(`tasksMax must be a positive integer: ${tasks}`);
  const systemdRun = options.systemdRunPath ?? "systemd-run";
  const flags = [
    "--user", "--scope", "--quiet", "--collect", "--expand-environment=no",
    "-p", `MemoryMax=${memory}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue", "-p", `TasksMax=${tasks}`, "--",
  ];
  const scope = [systemdRun, ...flags];
  const probe = spawnSync(systemdRun, [...flags, "/bin/true"], {
    stdio: "ignore", timeout: 5_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...managerEnvironment() },
  });
  if (probe.status === 0) return { home, exposed, scope };
  return { home, exposed, scope: null, scopeUnavailable: "a systemd user scope could not be made, so checks run without memory and task caps" };
}

/** bwrap arguments that hide the home and cut the network. They must come before the copy is bound, so a copy under the home stays visible. */
export function hidingArguments(sandbox: CheckSandbox): string[] {
  return [
    "--unshare-net",
    "--tmpfs", sandbox.home,
    ...sandbox.exposed.flatMap((folder) => ["--ro-bind", folder, folder]),
  ];
}
