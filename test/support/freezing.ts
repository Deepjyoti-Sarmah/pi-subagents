// What the tests of frozen copies set up around a root.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });

export function repository(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  git(dir, "commit", "-q", "--allow-empty", "-m", "empty");
  return dir;
}

/** Replaces the `cp` found in PATH by `script`; "$@" are its arguments and /usr/bin/cp the real one. */
export const replaceCp = (t: TestContext, dir: string, script: string): void => replaceProgram(t, dir, "cp", script);

export function replaceProgram(t: TestContext, dir: string, name: string, script: string): void {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => { process.env.PATH = before; });
}

/** Files that this process, which is the supervisor's, has open. */
export function openedHere(): string[] {
  return fs.readdirSync("/proc/self/fd").map((fd) => {
    try { return fs.readlinkSync(`/proc/self/fd/${fd}`); } catch { return ""; } // closed since
  });
}
