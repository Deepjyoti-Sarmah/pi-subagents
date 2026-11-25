// Runs git: in the repository only to find it and read its settings, otherwise in a private git directory.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Refusal } from "./refusal.ts";

/** Runs git without the repository's configuration; `succeeds` also lists the exit codes that are an answer. */
export type PrivateGit = (args: string[], input?: string, succeeds?: number[]) => string;

type Place = { cwd?: string; env?: NodeJS.ProcessEnv };

/** Without this, GIT_DIR or GIT_WORK_TREE would let a run describe a tree it did not run on. */
function withoutGitVariables(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
}

function runGit(args: string[], { cwd, env }: Place = {}, input = ""): SpawnSyncReturns<string> {
  return spawnSync("git", args, { encoding: "utf8", cwd, input, env: { ...withoutGitVariables(), GIT_NO_REPLACE_OBJECTS: "1", ...env }, maxBuffer: 64 * 1024 * 1024 });
}

function requireOutput(args: string[], result: SpawnSyncReturns<string>, succeeds = [0]): string {
  if (result.status === null || !succeeds.includes(result.status)) throw new Refusal(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout.replace(/\n$/, ""); // a name may end in white space
}

/** For commands that only look: they run no program and write no index, whatever the configuration says. */
export function findInRepository(...args: string[]): string {
  return requireOutput(args, runGit(["rev-parse", ...args]));
}

/** Settings that decide which files git ignores and which it rewrites. */
const KEPT = ["core.excludesFile", "core.autocrlf", "core.eol"];

function readSetting(name: string): string[] {
  const args = ["config", "--type=path", "--get", name];
  const result = runGit(args);
  return result.status === 1 ? [] : ["-c", `${name}=${requireOutput(args, result)}`];
}

/** Every other setting has its default. A commit graph could name another tree, and an attributes file is in no tree. */
const configure = (format: string) => `[core]
repositoryFormatVersion = 1
commitGraph = false
attributesFile = /dev/null
[extensions]
objectFormat = ${format}
`;

function createGitDirectory(directory: string): void {
  fs.mkdirSync(path.join(directory, "refs"));
  fs.mkdirSync(path.join(directory, "info"));
  fs.writeFileSync(path.join(directory, "HEAD"), "ref: refs/heads/none\n");
  fs.writeFileSync(path.join(directory, "config"), configure(findInRepository("--show-object-format")));
  const exclude = findInRepository("--git-path", "info/exclude");
  if (fs.existsSync(exclude)) fs.copyFileSync(exclude, path.join(directory, "info/exclude"));
}

/** The objects are the repository's own; its configuration, hooks, references and index are never opened. */
function describePlace(directory: string, top: string): Place {
  return {
    cwd: top,
    env: {
      GIT_DIR: directory,
      GIT_WORK_TREE: top,
      GIT_INDEX_FILE: path.join(directory, "index"),
      GIT_OBJECT_DIRECTORY: path.resolve(findInRepository("--git-path", "objects")),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
    },
  };
}

export function withPrivateGit<T>(top: string, use: (git: PrivateGit) => T): T {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-index-"));
  try {
    createGitDirectory(directory);
    const place = describePlace(directory, top);
    const settings = KEPT.flatMap(readSetting);
    return use((args, input, succeeds) => requireOutput(args, runGit([...settings, ...args], place, input), succeeds));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
