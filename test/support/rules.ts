import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const RULES = path.join(ROOT, "tools/rules.ts");
/** A check that never ends must fail its own assertion. */
const TIMEOUT = 300_000;
export const TEST_HEADER = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\n';

export type Files = Record<string, string>;
export type Rejected = [name: string, rule: string, files: Files];
export type Accepted = [name: string, files: Files];

/** A fake pi package is installed beside the real development packages, so resolvable pi imports can be tested. */
function installPackages(directory: string): void {
  const modules = path.join(directory, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  for (const name of ["typescript", "typebox", "@types", "undici-types"]) fs.symlinkSync(path.join(ROOT, "node_modules", name), path.join(modules, name));
  const pi = path.join(modules, "@earendil-works/pi-coding-agent");
  fs.mkdirSync(pi, { recursive: true });
  fs.writeFileSync(path.join(pi, "package.json"), '{"name":"@earendil-works/pi-coding-agent","type":"module","types":"./index.d.ts"}');
  fs.writeFileSync(path.join(pi, "index.d.ts"), "export declare const piVersion: string;\n");
}

export function writeProject(directory: string, files: Files): void {
  for (const [name, text] of Object.entries({ "package.json": '{"type":"module"}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), text);
  }
  installPackages(directory);
  fs.copyFileSync(path.join(ROOT, "tsconfig.json"), path.join(directory, "tsconfig.json"));
}

/** Checks every project in one process and returns the rules each one broke, or ["clean"]. */
function checkProjects(projects: Files[]): string[][] {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rules-test-"));
  try {
    const directories = projects.map((files, index) => {
      const directory = path.join(base, `p${index}`);
      fs.mkdirSync(directory);
      writeProject(directory, files);
      return directory;
    });
    const { stdout, stderr } = spawnSync(process.execPath, [RULES, ...directories], { encoding: "utf8", timeout: TIMEOUT });
    return directories.map((directory) => {
      const lines = stdout.split("\n").filter((line) => line.startsWith(`${directory}/`) || line.startsWith(`${directory}:`));
      if (lines.length === 1 && lines[0]?.endsWith("rules ok") === true) return ["clean"];
      const broken = new Set(lines.flatMap((line) => /\[([a-z-]+)\]/.exec(line)?.[1] ?? []));
      return broken.size > 0 ? [...broken].sort() : [`no result: ${stderr.slice(0, 300)}`];
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

export function runRules(args: string[], cwd: string = ROOT, tool: string = RULES): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", cwd, timeout: TIMEOUT });
  return { status: result.status, output: result.stdout + result.stderr };
}

/** Each rejected project must break exactly its one rule, and each accepted project none. */
export function testProjects(rejected: Rejected[], accepted: Accepted[]): void {
  const results = checkProjects([...rejected.map(([, , files]) => files), ...accepted.map(([, files]) => files)]);
  for (const [index, [name, rule]] of rejected.entries()) test(`rejects ${name}`, () => assert.deepEqual(results[index], [rule]));
  for (const [index, [name]] of accepted.entries()) test(`accepts ${name}`, () => assert.deepEqual(results[rejected.length + index], ["clean"]));
}
