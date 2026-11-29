import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import { SystemError } from "../../schema/system-error.ts";

export interface WriterWorkspace {
  repository: string;
  base: string;
  directory: string;
  stateFile: string;
}

type WorkspaceStatus = "active" | "abandoned" | "integrated";
interface WorkspaceState {
  repository: string;
  base: string;
  directory: string;
  status: WorkspaceStatus;
}

const DEFAULT_MAX_ARCHIVE_BYTES = 1_073_741_824;

/** Materializes a clean repository commit as a writer directory without a `.git` entry. */
export async function createWriterWorkspace(
  givenRepository: string,
  givenStorage: string,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  beforeCreate?: (workspace: WriterWorkspace) => Promise<void>,
): Promise<WriterWorkspace> {
  if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes < 1) throw new Error("writer archive limit must be a positive integer");
  const repository = await fs.realpath(givenRepository);
  const storage = await fs.realpath(givenStorage);
  if (isInside(repository, storage) || isInside(storage, repository)) throw new Error("writer storage and repository must be separate");

  const base = git(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  if (git(repository, ["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"]).length > 0) {
    throw new Error("dirty parent: staged, unstaged, untracked, or submodule changes must be resolved before creating a writer");
  }

  const name = `writer-${randomUUID()}`;
  const directory = path.join(storage, name);
  const stateDirectory = path.join(storage, ".writer-state");
  const stateFile = path.join(stateDirectory, `${name}.json`);
  const workspace = { repository, base, directory, stateFile };
  await beforeCreate?.(workspace);
  await fs.mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    await writeState(stateFile, { repository, base, directory, status: "active" });
    const archive = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repository, "archive", "--format=tar", base], { maxBuffer: maxArchiveBytes });
    execFileSync("tar", ["-xf", "-", "-C", directory], { input: archive, maxBuffer: 16_384 });
    const gitDirectory = git(repository, ["rev-parse", "--absolute-git-dir"]).trim();
    const commonDirectory = path.resolve(repository, git(repository, ["rev-parse", "--git-common-dir"]).trim());
    await refuseLiveRepositoryLinks(directory, [repository, gitDirectory, commonDirectory]);
    const current = git(repository, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    const status = git(repository, ["status", "--porcelain=v2", "--untracked-files=all", "--ignore-submodules=none"]);
    if (current !== base || status.length > 0) throw new Error("parent changed while the writer copy was created");
    return workspace;
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(stateFile, { force: true });
    throw error;
  }
}

async function refuseLiveRepositoryLinks(directory: string, protectedDirectories: readonly string[]): Promise<void> {
  for (const name of await fs.readdir(directory)) {
    const entry = path.join(directory, name);
    const stat = await fs.lstat(entry);
    if (stat.isDirectory()) {
      await refuseLiveRepositoryLinks(entry, protectedDirectories);
      continue;
    }
    if (!stat.isSymbolicLink()) continue;
    const link = await fs.readlink(entry);
    const lexical = path.resolve(path.dirname(entry), link);
    const target = await fs.realpath(entry).catch((error: unknown) => {
      if (Value.Check(SystemError, error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) return lexical;
      throw error;
    });
    if (protectedDirectories.some((protectedPath) => isInside(protectedPath, lexical) || isInside(protectedPath, target))) {
      throw new Error(`writer copy symlink reaches live repository or git metadata: ${entry}`);
    }
  }
}

/** Records that the writer ended without integration; the copy remains available for review. */
export async function markWriterWorkspaceAbandoned(workspace: WriterWorkspace): Promise<void> {
  await updateState(workspace, "abandoned");
}

/** Records successful integration without deleting the writer's copy. */
export async function markWriterWorkspaceIntegrated(workspace: WriterWorkspace): Promise<void> {
  await updateState(workspace, "integrated");
}

/** Reports retained writer copies that the caller does not currently own; reporting never removes one. */
export async function listAbandonedWriterCopies(
  givenStorage: string,
  activeDirectories: readonly string[] = [],
): Promise<string[]> {
  const storage = await fs.realpath(givenStorage);
  const active = new Set(await Promise.all(activeDirectories.map((directory) => fs.realpath(directory))));
  const abandoned: string[] = [];
  for (const entry of await fs.readdir(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("writer-")) continue;
    const directory = path.join(storage, entry.name);
    if (active.has(directory)) continue;
    const stateFile = path.join(storage, ".writer-state", `${entry.name}.json`);
    const state = await readState(stateFile).catch(() => null);
    if (state?.status !== "integrated") abandoned.push(directory);
  }
  return abandoned.sort();
}

async function updateState(workspace: WriterWorkspace, status: Exclude<WorkspaceStatus, "active">): Promise<void> {
  const current = await readState(workspace.stateFile);
  if (!current || current.directory !== workspace.directory || current.base !== workspace.base) throw new Error("writer workspace state does not match its recorded copy");
  await writeState(workspace.stateFile, { ...current, status });
}

async function readState(file: string): Promise<WorkspaceState | null> {
  const text = await fs.readFile(file, "utf8");
  const value: unknown = JSON.parse(text);
  if (!isWorkspaceState(value)) return null;
  return value;
}

function isWorkspaceState(value: unknown): value is WorkspaceState {
  if (typeof value !== "object" || value === null) return false;
  if (!("repository" in value) || typeof value.repository !== "string") return false;
  if (!("base" in value) || typeof value.base !== "string") return false;
  if (!("directory" in value) || typeof value.directory !== "string") return false;
  return "status" in value && (value.status === "active" || value.status === "abandoned" || value.status === "integrated");
}

async function writeState(file: string, state: WorkspaceState): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(state));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  const directory = await fs.open(path.dirname(file), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", repository, ...args], { encoding: "utf8", maxBuffer: 16_384 });
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}
