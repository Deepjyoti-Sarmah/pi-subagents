// What git says about the code a command runs on.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { Refusal } from "./refusal.ts";

/** Path to a git mode and blob id. */
export type TestFiles = Record<string, string>;
export type Subject = { commit: string; tree: string };

const TestFiles = Type.Record(Type.String(), Type.String());
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$|(^|\/)package\.json$/;

/** Without this, GIT_DIR or GIT_WORK_TREE would let a run describe a tree it did not run on. */
function withoutGitVariables(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
}

/** Other values of these would let a changed file look unchanged, one commit stand in for another, or a program change the index while it is hashed. */
const HONEST = ["core.sparseCheckout=false", "core.fileMode=true", "core.symlinks=true", "core.ignoreCase=false", "core.useReplaceRefs=false", "core.attributesFile=/dev/null", "core.hooksPath=/dev/null", "core.fsmonitor=false"].flatMap((setting) => ["-c", setting]);

function readGit(args: string[], extra: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync("git", [...HONEST, ...args], { encoding: "utf8", env: { ...withoutGitVariables(), ...extra }, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Refusal(`git ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout.trim();
}

/** These attributes are in no tree, and a filter in them decides what git reads from a file. */
function requireNoPrivateAttributes(): void {
  if (fs.existsSync(readGit(["rev-parse", "--git-path", "info/attributes"]))) throw new Refusal("git's info/attributes must not exist: it can hide a change from the tree");
}

/** A tree holds only the commit of a repository inside this one, whatever its files say. */
function requireNoInnerRepository(files: string): void {
  const inner = files.split("\0").find((line) => line.startsWith("160000 "));
  if (inner !== undefined) throw new Refusal(`${inner.slice(inner.indexOf("\t") + 1)} is a repository of its own, so the tree does not cover its files`);
}

function readAsStored(file: string, mode: string): Buffer {
  try {
    return mode === "120000" ? fs.readlinkSync(file, { encoding: "buffer" }) : fs.readFileSync(file);
  } catch (error) {
    throw new Refusal(`${file} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Attributes, filters and end-of-line settings can store different bytes as one blob. */
function requireStoredAsIs(top: string, files: string): void {
  for (const line of files.split("\0").filter((entry) => entry !== "")) {
    const name = line.slice(line.indexOf("\t") + 1);
    const [mode = "", id = ""] = line.split(" ");
    const content = readAsStored(path.join(top, name), mode);
    const hash = crypto.createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    if (hash !== id) throw new Refusal(`${name} is not stored as it is on disk: an attribute, filter or end-of-line setting rewrites it`);
  }
}

/** The setting core.worktree can name any directory. */
function readTop(): string {
  const top = readGit(["rev-parse", "--show-toplevel"]);
  const here = path.relative(fs.realpathSync(top), process.cwd());
  if (here === ".." || here.startsWith("../")) throw new Refusal(`${process.cwd()} is outside the working tree ${top}`);
  return top;
}

/** The whole working tree, including uncommitted and untracked files, without touching the real index. */
function hashWorkingTree(): string {
  requireNoPrivateAttributes();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-index-"));
  try {
    const index = { GIT_INDEX_FILE: path.join(directory, "index") };
    const top = readTop();
    readGit(["-C", top, "read-tree", "HEAD"], index); // keeps tracked files that are also ignored
    readGit(["-C", top, "add", "-A"], index);
    const files = readGit(["-C", top, "ls-files", "--stage", "-z"], index);
    requireNoInnerRepository(files);
    requireStoredAsIs(top, files);
    return readGit(["write-tree"], index);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export function describeSubject(): Subject {
  return { commit: readGit(["rev-parse", "HEAD"]), tree: hashWorkingTree() };
}

export function readCommittedTree(): string {
  return readGit(["rev-parse", "HEAD^{tree}"]);
}

/** Where in the repository the command runs; empty at the top. */
export function readDirectoryInRepository(): string {
  return readGit(["rev-parse", "--show-prefix"]);
}

/** One ledger is shared by every worktree of the repository. */
export function locateEvidenceDirectory(): string {
  return path.join(path.resolve(readGit(["rev-parse", "--git-common-dir"])), "evidence");
}

export function listTestFiles(tree: string): TestFiles {
  const listing = readGit(["ls-tree", "-r", "-z", "--full-tree", tree]);
  const files = listing.split("\0").filter((line) => line !== "").map((line): [string, string] => {
    const tab = line.indexOf("\t"); // a name may contain more
    return [line.slice(tab + 1), line.slice(0, tab)];
  });
  return Object.fromEntries(files.filter(([name]) => TEST_FILE.test(name)).sort());
}

export function parseTestFiles(text: string): TestFiles {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(TestFiles, value)) throw new Refusal("a stored list of test files is malformed");
  return value;
}
