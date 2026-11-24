// What git says about the code a command runs on.
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { findInRepository, withPrivateGit } from "./git.ts";
import { Refusal } from "./refusal.ts";
import { hashWorkingTree } from "./tree.ts";

/** Path to a git mode and blob id. */
export type TestFiles = Record<string, string>;
export type Subject = { commit: string; tree: string };

const TestFiles = Type.Record(Type.String(), Type.String());
const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[^/]+$|(^|\/)package\.json$/;

/** These attributes are in no tree, and a filter in them decides what git reads from a file. */
function requireNoPrivateAttributes(): void {
  if (fs.existsSync(findInRepository("--git-path", "info/attributes"))) throw new Refusal("git's info/attributes must not exist: it can hide a change from the tree");
}

/** The setting core.worktree can name any directory. */
function readTop(): string {
  const top = findInRepository("--show-toplevel");
  const here = path.relative(top, process.cwd());
  if (here === ".." || here.startsWith("../")) throw new Refusal(`${process.cwd()} is outside the working tree ${top}`);
  return top;
}

export function describeSubject(): Subject {
  requireNoPrivateAttributes();
  const top = readTop();
  const commit = findInRepository("HEAD");
  return { commit, tree: withPrivateGit(top, (git) => hashWorkingTree(git, top, commit)) };
}

export function readCommittedTree(commit: string): string {
  return withPrivateGit(readTop(), (git) => git(["rev-parse", `${commit}^{tree}`]));
}

/** Where in the repository the command runs; empty at the top. */
export function readDirectoryInRepository(): string {
  return findInRepository("--show-prefix");
}

/** One ledger is shared by every worktree of the repository. */
export function locateEvidenceDirectory(): string {
  return path.join(path.resolve(findInRepository("--git-common-dir")), "evidence");
}

export function listTestFiles(tree: string): TestFiles {
  const listing = withPrivateGit(readTop(), (git) => git(["ls-tree", "-r", "-z", tree]));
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
