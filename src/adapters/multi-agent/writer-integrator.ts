import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { SystemError } from "../../schema/system-error.ts";
import type { WriterWorkspace } from "./writer-workspace.ts";

export interface WriterIntegrationCheck {
  command: readonly string[];
  timeoutMs?: number;
}

export interface WriterIntegratorOptions {
  repository: string;
  storage: string;
  resultBranch: string;
  check?: WriterIntegrationCheck;
}

export interface WriterIntegrationResult {
  commit: string;
  directory: string;
  branch: string;
}

export interface WriterIntegrator {
  integrate(workspaces: readonly WriterWorkspace[], beforeIntegrate?: () => Promise<void>): Promise<WriterIntegrationResult>;
}

/** Integrates writer snapshots serially, checking each merged result before a compare-and-swap branch update. */
export function createWriterIntegrator(options: WriterIntegratorOptions): WriterIntegrator {
  const check = options.check;
  if (!check || check.command.length === 0 || check.command[0]?.trim().length === 0) throw new Error("a post-merge check is required");
  const timeoutMs = check.timeoutMs ?? 15 * 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("post-merge check timeout must be a positive integer");
  let tail: Promise<void> = Promise.resolve();

  return {
    integrate(workspaces, beforeIntegrate) {
      const result = tail.then(async () => {
        const storage = await fs.realpath(options.storage);
        return withFileLock(path.join(storage, "integration.lock"), async () => {
          await beforeIntegrate?.();
          return integrateWorkspaces(options, check, workspaces, timeoutMs);
        });
      });
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

async function withFileLock<T>(file: string, action: () => Promise<T>): Promise<T> {
  const child = spawn("flock", ["--no-fork", "--exclusive", file, process.execPath, "-e", "process.stdout.write('READY\\n');process.stdin.on('end',()=>process.exit(0));process.stdin.resume()"], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ready = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  let acquired = false;
  let output = "";
  closed.promise.catch(() => {});
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes("READY\n")) {
      acquired = true;
      ready.resolve();
    }
  });
  child.once("error", (error: Error) => {
    ready.reject(error);
    closed.reject(error);
  });
  child.once("close", (code) => {
    if (!acquired) ready.reject(new Error(`could not acquire the integration lock: exit ${String(code)}`));
    if (code === 0) closed.resolve();
    else closed.reject(new Error(`integration lock holder exited with ${String(code)}`));
  });
  await ready.promise;
  try {
    return await action();
  } finally {
    child.stdin.end();
    await closed.promise.catch(() => {});
  }
}

async function integrateWorkspaces(
  options: WriterIntegratorOptions,
  check: WriterIntegrationCheck,
  workspaces: readonly WriterWorkspace[],
  timeoutMs: number,
): Promise<WriterIntegrationResult> {
  if (workspaces.length === 0) throw new Error("at least one writer copy is required");
  const repository = await fs.realpath(options.repository);
  const storage = await fs.realpath(options.storage);
  if (workspaces.some((workspace) => workspace.repository !== repository || workspace.base !== workspaces[0]?.base)) {
    throw new Error("writer copies must share the same repository and recorded base");
  }
  const base = workspaces[0]?.base;
  if (!base) throw new Error("writer copies have no recorded base");
  const branch = options.resultBranch;
  const ref = `refs/heads/${branch}`;
  requireCleanParent(repository);
  git(repository, ["check-ref-format", "--branch", branch]);
  const sourceHead = git(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  const prior = readRef(repository, ref);
  const starts = prior ?? base;
  refuseCheckedOutBranch(repository, ref);

  const directory = path.join(storage, `integration-${randomUUID()}`);
  await fs.mkdir(directory, { mode: 0o700 });
  const integration = path.join(directory, "result");
  git(repository, ["clone", "--shared", "--quiet", repository, integration]);
  git(integration, ["checkout", "--detach", starts]);
  for (const [index, workspace] of workspaces.entries()) {
    const noGit = await hasNoGitMetadata(workspace.directory);
    if (!noGit) throw new Error(`writer copy ${index + 1} exposes git metadata`);
    const candidate = path.join(directory, `writer-${index + 1}`);
    git(repository, ["clone", "--shared", "--quiet", repository, candidate]);
    git(candidate, ["checkout", "--detach", workspace.base]);
    git(candidate, ["config", "user.name", "pi-subagents"]);
    git(candidate, ["config", "user.email", "pi-subagents@localhost"]);
    await replaceTree(workspace.directory, candidate);
    git(candidate, ["add", "-A"]);
    const changed = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", candidate, "diff", "--cached", "--quiet"], { encoding: "utf8" });
    if (changed.error) throw changed.error;
    if (changed.status === 0) continue;
    if (changed.status !== 1) throw new Error(`could not inspect writer ${index + 1} changes: ${changed.stderr.trim()}`);
    git(candidate, ["commit", "-m", `writer ${index + 1}`]);
    git(integration, ["fetch", candidate, "HEAD"]);
    const merged = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", integration, "merge", "--no-commit", "--no-ff", "FETCH_HEAD"], { encoding: "utf8" });
    if (merged.error) throw merged.error;
    if (merged.status !== 0) throw new Error(`textual conflict integrating writer ${index + 1}; preserved at ${directory}: ${merged.stderr.trim()} ${merged.stdout.trim()}`);
    runCheck(integration, check.command, timeoutMs);
    git(integration, ["commit", "--no-edit"]);
  }

  const commit = git(integration, ["rev-parse", "HEAD"]).trim();
  git(repository, ["fetch", integration, "HEAD"]);
  requireCleanParent(repository);
  refuseCheckedOutBranch(repository, ref);
  const currentHead = git(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  if (currentHead !== sourceHead || readRef(repository, ref) !== prior) {
    throw new Error(`parent or result branch moved during integration; preserved at ${directory}`);
  }
  const empty = "0".repeat(commit.length);
  const update = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repository, "update-ref", ref, commit, prior ?? empty], { encoding: "utf8" });
  if (update.error) throw update.error;
  if (update.status !== 0) throw new Error(`result branch compare-and-swap failed; preserved at ${directory}: ${update.stderr.trim()}`);
  return { commit, directory: integration, branch };
}

async function hasNoGitMetadata(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, ".git"));
    return false;
  } catch (error) {
    if (Value.Check(SystemError, error) && error.code === "ENOENT") return true;
    throw error;
  }
}

async function replaceTree(source: string, target: string): Promise<void> {
  for (const name of await fs.readdir(target)) if (name !== ".git") await fs.rm(path.join(target, name), { recursive: true, force: true });
  for (const name of await fs.readdir(source)) {
    if (name === ".git") throw new Error("writer copies cannot contain a .git entry");
    await fs.cp(path.join(source, name), path.join(target, name), { recursive: true, force: true, verbatimSymlinks: true });
  }
}

function requireCleanParent(repository: string): void {
  const status = git(repository, ["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status.length > 0) throw new Error("dirty parent: staged, unstaged, untracked, or submodule changes prevent integration");
}

function refuseCheckedOutBranch(repository: string, ref: string): void {
  const worktrees = git(repository, ["worktree", "list", "--porcelain"]);
  if (worktrees.split("\n").some((line) => line === `branch ${ref}`)) throw new Error("result branch is checked out and cannot be integrated");
}

function readRef(repository: string, ref: string): string | null {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repository, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" });
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout.trim() : null;
}

function runCheck(directory: string, command: readonly string[], timeoutMs: number): void {
  const [program, ...args] = command;
  if (!program) throw new Error("a post-merge check is required");
  const result = spawnSync(program, args, { cwd: directory, encoding: "utf8", timeout: timeoutMs });
  if (result.error) throw new Error(`post-merge check could not complete: ${String(result.error)}`);
  if (result.status !== 0) throw new Error(`post-merge check failed with exit ${String(result.status)}; result preserved at ${directory}: ${result.stderr.trim()}`);
}

function git(directory: string, args: readonly string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", directory, ...args], { encoding: "utf8", maxBuffer: 1_048_576 });
}
