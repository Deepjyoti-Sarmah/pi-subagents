// unchecked-file and the package file: nothing that runs may sit where the other rules do not look.
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { Refusal } from "../ledger/refusal.ts";
import { type Project, readProjectFile, type Violation } from "./project.ts";

const NOT_SOURCE = new Set(["node_modules", "prototype", "docs"]);
const SOURCE = new Set(["src", "test", "tools"]);
const Versions = Type.Record(Type.String(), Type.String());
const PackageFile = Type.Object({ dependencies: Type.Optional(Versions), optionalDependencies: Type.Optional(Versions), devDependencies: Type.Optional(Versions) });

function isSource(relative: string): boolean {
  return SOURCE.has(relative.split("/")[0] ?? "");
}

/** Node runs a file without an extension as JavaScript, so under src, test and tools that is code too. */
function isCode(relative: string): boolean {
  const name = path.basename(relative);
  return /\.([cm]?[jt]sx?|node|wasm)$/.test(name) || (path.extname(name) === "" && isSource(relative));
}

function listFiles(root: string, directory: string): fs.Dirent[] {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(directory, entry.name);
    const isHiddenDirectory = entry.isDirectory() && entry.name.startsWith(".") && !isSource(relative);
    if (isHiddenDirectory || NOT_SOURCE.has(relative)) return [];
    return entry.isDirectory() ? listFiles(root, relative) : [entry];
  });
}

/** Files are read from disk, because the compiler only knows the ones that its settings include. */
export function checkEveryFileIsChecked({ root, files }: Project): Violation[] {
  const checked = new Set(files.map((file) => file.fileName).filter((name) => !/\.(tsx|mts|cts)$/.test(name)));
  return listFiles(root, "").flatMap((entry) => {
    const name = path.join(entry.parentPath, entry.name);
    const isUnsafe = isCode(path.relative(root, name)) || entry.isSymbolicLink();
    return isUnsafe && !checked.has(name) ? [{ file: path.relative(root, name), line: 1, rule: "unchecked-file", message: "source must be a .ts file under src, test or tools" }] : [];
  });
}

function readPackageFile(root: string): unknown {
  const text = readProjectFile(root, "package.json");
  try {
    return JSON.parse(text);
  } catch {
    throw new Refusal("package.json is malformed");
  }
}

export function checkPackageFile(root: string): Violation[] {
  const content = readPackageFile(root);
  const violation = (message: string): Violation => ({ file: "package.json", line: 1, rule: "dependencies", message });
  if (!Value.Check(PackageFile, content)) return [violation("package.json is malformed")];
  const runtime = Object.keys({ ...content.dependencies, ...content.optionalDependencies }).map((name) => violation(`runtime dependency ${name}`));
  const loose = Object.entries(content.devDependencies ?? {}).filter(([, version]) => !/^\d+\.\d+\.\d+$/.test(version)).map(([name]) => violation(`${name} needs an exact version`));
  return [...runtime, ...loose];
}
