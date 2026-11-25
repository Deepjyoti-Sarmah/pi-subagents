import { spawnSync } from "node:child_process";

export type BwrapCapability =
  | { available: true; path: string }
  | { available: false; path: string; reason: string };

export function probeBwrap(path = "bwrap"): BwrapCapability {
  const result = spawnSync(path, [
    "--unshare-pid", "--as-pid-1", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true",
  ], { encoding: "utf8", stdio: "ignore", timeout: 2_000 });
  if (result.status === 0) return { available: true, path };
  return { available: false, path, reason: "bwrap PID namespace containment is unavailable" };
}
