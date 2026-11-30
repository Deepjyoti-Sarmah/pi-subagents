import { spawn } from "node:child_process";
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
  await requireCleanParent(repository);
  await git(repository, ["check-ref-format", "--branch", branch]);
  const sourceHead = (await git(repository, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  const prior = await readRef(repository, ref);
  const starts = prior ?? base;
  await refuseCheckedOutBranch(repository, ref);

  const directory = path.join(storage, `integration-${randomUUID()}`);
  await fs.mkdir(directory, { mode: 0o700 });
  const integration = path.join(directory, "result");
  await git(repository, ["clone", "--shared", "--quiet", repository, integration]);
  await git(integration, ["checkout", "--detach", starts]);
  for (const [index, workspace] of workspaces.entries()) {
    const noGit = await hasNoGitMetadata(workspace.directory);
    if (!noGit) throw new Error(`writer copy ${index + 1} exposes git metadata`);
    const candidate = path.join(directory, `writer-${index + 1}`);
    await git(repository, ["clone", "--shared", "--quiet", repository, candidate]);
    await git(candidate, ["checkout", "--detach", workspace.base]);
    await git(candidate, ["config", "user.name", "pi-subagents"]);
    await git(candidate, ["config", "user.email", "pi-subagents@localhost"]);
    await replaceTree(workspace.directory, candidate);
    await git(candidate, ["add", "-A"]);
    const changed = await gitResult(candidate, ["diff", "--cached", "--quiet"]);
    if (changed.error) throw changed.error;
    if (changed.status === 0) continue;
    if (changed.status !== 1) throw new Error(`could not inspect writer ${index + 1} changes: ${changed.stderr.trim()}`);
    await git(candidate, ["commit", "-m", `writer ${index + 1}`]);
    await git(integration, ["fetch", candidate, "HEAD"]);
    const merged = await gitResult(integration, ["merge", "--no-commit", "--no-ff", "FETCH_HEAD"]);
    if (merged.error) throw merged.error;
    if (merged.status !== 0) throw new Error(`textual conflict integrating writer ${index + 1}; preserved at ${directory}: ${merged.stderr.trim()} ${merged.stdout.trim()}`);
    await runCheck(integration, check.command, timeoutMs);
    await git(integration, ["commit", "--no-edit"]);
  }

  const commit = (await git(integration, ["rev-parse", "HEAD"])).trim();
  await git(repository, ["fetch", integration, "HEAD"]);
  await requireCleanParent(repository);
  await refuseCheckedOutBranch(repository, ref);
  const currentHead = (await git(repository, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (currentHead !== sourceHead || await readRef(repository, ref) !== prior) {
    throw new Error(`parent or result branch moved during integration; preserved at ${directory}`);
  }
  const empty = "0".repeat(commit.length);
  const update = await gitResult(repository, ["update-ref", ref, commit, prior ?? empty]);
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

async function requireCleanParent(repository: string): Promise<void> {
  const status = await git(repository, ["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status.length > 0) throw new Error("dirty parent: staged, unstaged, untracked, or submodule changes prevent integration");
}

async function refuseCheckedOutBranch(repository: string, ref: string): Promise<void> {
  const worktrees = await git(repository, ["worktree", "list", "--porcelain"]);
  if (worktrees.split("\n").some((line) => line === `branch ${ref}`)) throw new Error("result branch is checked out and cannot be integrated");
}

async function readRef(repository: string, ref: string): Promise<string | null> {
  const result = await gitResult(repository, ["rev-parse", "--verify", "--quiet", ref]);
  if (result.error) throw result.error;
  return result.status === 0 ? result.stdout.trim() : null;
}

async function runCheck(directory: string, command: readonly string[], timeoutMs: number): Promise<void> {
  const [program, ...args] = command;
  if (!program) throw new Error("a post-merge check is required");
  const result = await runProgram(program, args, directory, timeoutMs);
  if (result.error) throw new Error(`post-merge check could not complete: ${String(result.error)}`);
  if (result.timedOut) throw new Error(`post-merge check could not complete: timed out after ${timeoutMs} ms; result preserved at ${directory}`);
  if (result.status !== 0) throw new Error(`post-merge check failed with exit ${String(result.status)}; result preserved at ${directory}: ${result.stderr.trim()}`);
}

interface ProgramResult { status: number | null; stdout: string; stderr: string; timedOut: boolean; error?: Error }

const OUTPUT_LIMIT = 1_048_576;

/**
 * Runs a program without blocking the event loop. It leads its own process group, so on a timeout, and once it ends,
 * that whole group is killed: nothing it started outlives it. Only that group is ever signalled.
 */
function runProgram(program: string, args: readonly string[], cwd: string, timeoutMs?: number): Promise<ProgramResult> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let error: Error | undefined;
    const killGroup = (): void => {
      const pid = child.pid;
      if (pid === undefined || pid <= 1) return;
      try { process.kill(-pid, "SIGKILL"); } catch { /* the group is already gone */ }
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < OUTPUT_LIMIT) stderr += chunk.toString(); });
    child.once("error", (cause: Error) => { error = cause; });
    child.once("close", (status) => {
      if (timer !== undefined) clearTimeout(timer);
      killGroup();
      resolve({ status, stdout, stderr, timedOut, ...(error === undefined ? {} : { error }) });
    });
  });
}

const GIT_FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C"];

function gitResult(directory: string, args: readonly string[]): Promise<ProgramResult> {
  return runProgram("git", [...GIT_FLAGS, directory, ...args], directory);
}

async function git(directory: string, args: readonly string[]): Promise<string> {
  const result = await gitResult(directory, args);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed with exit ${String(result.status)}: ${result.stderr.trim()}`);
  return result.stdout;
}
