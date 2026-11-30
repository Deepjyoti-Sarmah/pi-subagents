import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { Check } from "../../schema/assignment.ts";

interface Entry {
  kind: "directory" | "file" | "symlink" | "other";
  mode: number;
  value: string;
}

export interface ScopeGuard {
  restoreProtected(check: Check): Promise<string[]>;
  compare(scope: readonly string[], check: Check): Promise<string[]>;
  remove(): Promise<void>;
}

/** Keeps a private run-start copy for protected-file restoration and the final scope comparison. */
export async function captureScope(root: string, snapshot: string): Promise<ScopeGuard> {
  execFileSync("/usr/bin/cp", ["-a", "--reflink=auto", "-T", "--", root, snapshot], { stdio: "pipe" });

  const current = (): Promise<Map<string, Entry>> => readTree(root);
  const original = (): Promise<Map<string, Entry>> => readTree(snapshot);

  return {
    async restoreProtected(check) {
      const [beforeNames, afterNames] = await Promise.all([readNames(snapshot), readNames(root)]);
      const protectedRoots = protectedPaths(root, new Set([...beforeNames, ...afterNames]), check);
      const [before, after] = await Promise.all([readTree(snapshot, protectedRoots), readTree(root, protectedRoots)]);
      const changed = [...new Set([...before.keys(), ...after.keys()])]
        .filter((name) => different(before.get(name), after.get(name)))
        .filter((name) => protectedRoots.some((rootName) => name === rootName || name.startsWith(rootName + path.sep)));
      const restore = new Set(changed.map((name) => protectedRoots.find((rootName) => name === rootName || name.startsWith(rootName + path.sep))).filter((name): name is string => name !== undefined));
      for (const name of restore) await restorePath(snapshot, root, name);
      return changed.sort();
    },
    async compare(scope, check) {
      if (scope.some((entry) => path.normalize(entry).replace(/\/$/, "") === ".")) return [];
      const [beforeNames, afterNames] = await Promise.all([readNames(snapshot), readNames(root)]);
      const protectedRoots = protectedPaths(root, new Set([...beforeNames, ...afterNames]), check);
      const watch = [...new Set([...beforeNames, ...afterNames])]
        .filter((name) => !inScope(scope, name) || protectedRoots.some((rootName) => name === rootName || name.startsWith(rootName + path.sep)));
      const [before, after] = await Promise.all([readTree(snapshot, watch), readTree(root, watch)]);
      return [...new Set([...before.keys(), ...after.keys()])]
        .filter((name) => different(before.get(name), after.get(name)))
        .filter((name) => !inScope(scope, name) || protectedRoots.some((rootName) => name === rootName || name.startsWith(rootName + path.sep)))
        .sort();
    },
    remove: () => removeSnapshot(snapshot),
  };
}

async function readTree(root: string, only?: readonly string[]): Promise<Map<string, Entry>> {
  const found = new Map<string, Entry>();
  async function walk(relative = ""): Promise<void> {
    const directory = path.join(root, relative);
    for (const name of (await fs.readdir(directory)).sort()) {
      const child = path.join(relative, name);
      if (only && !only.some((wanted) => wanted === child || wanted.startsWith(child + path.sep) || child.startsWith(wanted + path.sep))) continue;
      const absolute = path.join(root, child);
      const stat = await fs.lstat(absolute);
      const mode = stat.mode & 0o7777;
      if (stat.isDirectory()) {
        found.set(child, { kind: "directory", mode, value: "" });
        await walk(child);
      } else if (stat.isFile()) {
        const bytes = await fs.readFile(absolute);
        found.set(child, { kind: "file", mode, value: createHash("sha256").update(bytes).digest("hex") });
      } else if (stat.isSymbolicLink()) {
        found.set(child, { kind: "symlink", mode: 0, value: await fs.readlink(absolute) });
      } else {
        found.set(child, { kind: "other", mode, value: String(stat.mode & 0o170000) });
      }
    }
  }
  await walk();
  return found;
}

async function readNames(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(relative = ""): Promise<void> {
    const directory = path.join(root, relative);
    for (const name of (await fs.readdir(directory)).sort()) {
      const child = path.join(relative, name);
      found.push(child);
      if ((await fs.lstat(path.join(root, child))).isDirectory()) await walk(child);
    }
  }
  await walk();
  return found;
}

function different(before: Entry | undefined, after: Entry | undefined): boolean {
  return before?.kind !== after?.kind || before?.mode !== after?.mode || before?.value !== after?.value;
}

function protectedPaths(root: string, names: ReadonlySet<string>, check: Check): string[] {
  const paths = new Set<string>([".git", "test", "tests"]);
  for (const name of names) {
    const base = path.basename(name);
    const parts = name.split(path.sep);
    const git = parts.indexOf(".git");
    if (git >= 0) paths.add(parts.slice(0, git + 1).join(path.sep));
    else if (parts[0] === "test" || parts[0] === "tests") paths.add(parts[0]);
    else if (isManifest(base) || isCheckConfig(base)) paths.add(name);
  }
  for (const file of checkFiles(root, check)) paths.add(file);
  return [...paths];
}

function isManifest(name: string): boolean {
  return ["package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].includes(name);
}

function isCheckConfig(name: string): boolean {
  return name === "Makefile" || name === "justfile" || /^(tsconfig|vitest\.config|jest\.config|playwright\.config|mocha\.config|eslint\.config|biome\.config)/.test(name);
}

function checkFiles(root: string, check: Check): string[] {
  const args = check.command.slice(1);
  const inline = args.flatMap((argument, index) => argument === "-c" ? [args[index + 1] ?? ""] : []);
  const candidates = [
    ...args.filter((argument) => argument !== "-c"),
    ...inline.flatMap((script) => {
      return [...script.matchAll(/\b([A-Za-z0-9_.-]+\.(?:sh|bash|js|mjs|cjs|ts|json|ya?ml))\b/g)].map((match) => match[1] ?? "");
    }),
  ];
  return candidates.flatMap((argument) => {
    if (argument.startsWith("-") || argument.includes("\n")) return [];
    const relative = path.isAbsolute(argument) ? path.relative(root, argument) : path.normalize(argument);
    return !relative.startsWith("..") && !path.isAbsolute(relative) && relative !== "." ? [relative] : [];
  });
}

async function restorePath(snapshot: string, root: string, relative: string): Promise<void> {
  const from = path.join(snapshot, relative);
  const to = path.join(root, relative);
  await realParents(root, relative);
  await fs.rm(to, { recursive: true, force: true });
  if (!(await exists(from))) return;
  await copyNode(from, to);
}

/**
 * Makes every parent of `relative` under `root` a real directory, so a later rm or copy cannot follow a symlink the child
 * planted out of the root. A symlink or non-directory parent is removed itself (rm on a link removes the link, not its target).
 */
async function realParents(root: string, relative: string): Promise<void> {
  const parts = path.dirname(relative).split(path.sep).filter((part) => part !== "" && part !== ".");
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(() => undefined);
    if (stat?.isDirectory()) continue;
    if (stat !== undefined) await fs.rm(current, { force: true });
    await fs.mkdir(current);
  }
}

/** Copies ordinary entries without following links. Special files remain represented in the baseline but are not opened. */
async function copyNode(from: string, to: string): Promise<void> {
  const stat = await fs.lstat(from);
  if (stat.isSymbolicLink()) {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.symlink(await fs.readlink(from), to);
    return;
  }
  if (stat.isFile()) {
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    await fs.chmod(to, stat.mode & 0o7777);
    return;
  }
  if (!stat.isDirectory()) return;
  await fs.mkdir(to, { mode: 0o700 });
  await fs.chmod(to, 0o700); // umask can otherwise make a private snapshot directory unusable
  for (const name of (await fs.readdir(from)).sort()) await copyNode(path.join(from, name), path.join(to, name));
  await fs.chmod(to, stat.mode & 0o7777);
}

async function exists(name: string): Promise<boolean> {
  try { await fs.lstat(name); return true; } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

/** The snapshot is private to the supervisor; restore directory permissions before recursive removal. */
async function removeSnapshot(snapshot: string): Promise<void> {
  async function openDirectories(directory: string): Promise<void> {
    if (!(await exists(directory))) return;
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory()) return;
    await fs.chmod(directory, 0o700);
    for (const name of await fs.readdir(directory)) await openDirectories(path.join(directory, name));
  }
  await openDirectories(snapshot);
  await fs.rm(snapshot, { recursive: true, force: true });
}

function inScope(scope: readonly string[], relative: string): boolean {
  return scope.some((entry) => {
    const allowed = path.normalize(entry).replace(/\/$/, "");
    return allowed === "." || relative === allowed || relative.startsWith(allowed + path.sep);
  });
}
