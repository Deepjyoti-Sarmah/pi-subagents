// Hashes the working tree, and refuses what a tree of git would not show.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PrivateGit } from "./git.ts";
import { Refusal } from "./refusal.ts";

type File = { name: string; mode: string; id: string };

const splitNames = (text: string) => text.split("\0").filter((entry) => entry !== "");

function listAddedFiles(git: PrivateGit): File[] {
  return splitNames(git(["ls-files", "--stage", "-z"])).map((line) => {
    const tab = line.indexOf("\t"); // a name may contain more
    const [mode = "", id = ""] = line.slice(0, tab).split(" ");
    return { name: line.slice(tab + 1), mode, id };
  });
}

/** A tree holds only the commit of a repository inside this one, whatever its files say. */
function requireNoInnerRepository(files: File[]): void {
  const inner = files.find(({ mode }) => mode === "160000");
  if (inner !== undefined) throw new Refusal(`${inner.name} is a repository of its own, so the tree does not cover its files`);
}

function requireReadable<T>(name: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Refusal(`${name} cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function notAsOnDisk(name: string): Refusal {
  return new Refusal(`${name} is not stored as it is on disk: an attribute, filter or end-of-line setting rewrites it`);
}

/** Attributes and end-of-line settings can store different bytes as one blob. */
function requireStoredAsIs(top: string, files: File[]): void {
  for (const { name, mode, id } of files) {
    const file = path.join(top, name);
    const content = requireReadable(name, () => mode === "120000" ? fs.readlinkSync(file, { encoding: "buffer" }) : fs.readFileSync(file));
    const hash = crypto.createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
    if (hash !== id) throw notAsOnDisk(name);
  }
}

/** The private configuration defines no filter, so the bytes above are those before any filter. */
function requireNoFilter(git: PrivateGit, files: File[]): void {
  const answers = splitNames(git(["check-attr", "-z", "--stdin", "filter"], files.map(({ name }) => `${name}\0`).join("")));
  const filtered = files.find((_file, index) => !["unspecified", "unset", "set"].includes(answers[index * 3 + 2] ?? ""));
  if (filtered !== undefined) throw notAsOnDisk(filtered.name);
}

function listParents(files: File[]): Set<string> {
  const parents = new Set<string>();
  for (const { name } of files) {
    for (let parent = path.dirname(name); parent !== "." && !parents.has(parent); parent = path.dirname(parent)) parents.add(parent);
  }
  return parents;
}

function listIgnored(git: PrivateGit, names: string[]): Set<string> {
  if (names.length === 0) return new Set();
  const asked = names.map((name) => `./${name}\0`).join(""); // without ./ a colon would begin a pattern
  return new Set(splitNames(git(["check-ignore", "-z", "--stdin"], asked, [0, 1])).map((name) => name.slice("./".length)));
}

function listEntries(top: string, directory: string): fs.Dirent[] {
  return requireReadable(directory, () => fs.readdirSync(path.join(top, directory), { withFileTypes: true }));
}

/** Git passes over directories it cannot list, anything named .git, pipes, sockets and devices. */
function requireNothingUnseen(git: PrivateGit, top: string, files: File[]): void {
  const explained = new Set([".git", ...files.map(({ name }) => name), ...listParents(files)]);
  for (let level = [""]; level.length > 0;) {
    const entries = level.flatMap((directory) => listEntries(top, directory).map((entry) => ({ name: path.join(directory, entry.name), isDirectory: entry.isDirectory() })));
    const ignored = listIgnored(git, entries.map(({ name }) => name).filter((name) => !explained.has(name)));
    const unseen = entries.find(({ name, isDirectory }) => !isDirectory && !explained.has(name) && !ignored.has(name));
    if (unseen !== undefined) throw new Refusal(`${unseen.name} is in no tree: git cannot add it`);
    level = entries.filter(({ name, isDirectory }) => isDirectory && name !== ".git" && !ignored.has(name)).map(({ name }) => name);
  }
}

/** Git has settings and caches that this file does not know, so its answer is compared with what it was asked to add. */
function writeTree(git: PrivateGit, files: File[]): string {
  if (files.length === 0) throw new Refusal("the tree is empty");
  const tree = git(["write-tree"]);
  const held = splitNames(git(["ls-tree", "-r", "-z", tree]));
  const isComplete = held.length === files.length && files.every(({ name, mode, id }, index) => held[index] === `${mode} blob ${id}\t${name}`);
  if (!isComplete) throw new Refusal(`the tree ${tree} does not hold the files of the working tree`);
  return tree;
}

/** The working tree: every tracked file, and every untracked file that git does not ignore, committed or not. */
export function hashWorkingTree(git: PrivateGit, top: string, commit: string): string {
  git(["read-tree", commit]); // keeps tracked files that are also ignored
  git(["add", "-A"]);
  const files = listAddedFiles(git);
  requireNoInnerRepository(files);
  requireStoredAsIs(top, files);
  requireNoFilter(git, files);
  requireNothingUnseen(git, top, files);
  return writeTree(git, files);
}
