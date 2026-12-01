// Ticket 11's block corpus: builds the fixture sources, outside checks and drive config from
// docs/evidence/ticket-11-blocks/blocks.json, and proves every check against its reference.
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

interface Case { args: unknown[]; expected: unknown }
interface Fn { file: string; name: string; params: string; doc: string; reference: string; cases: Case[] }
interface BlockSpec { blockId: string; source: string; task: string; allowedPaths: string[]; functions: Fn[] }
interface Spec { sources: Record<string, string>; blocks: BlockSpec[] }

function require(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, name: string): string {
  require(typeof value === "string" && value.length > 0, `${name} must be a non-empty string`);
  return value;
}

function readSpec(file: string): Spec {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  require(isRecord(raw) && isRecord(raw.sources) && Array.isArray(raw.blocks), "spec needs sources and blocks");
  const sources: Record<string, string> = {};
  for (const [name, about] of Object.entries(raw.sources)) {
    require(/^[\w-]+$/.test(name), `bad source name: ${name}`);
    sources[name] = text(about, `sources.${name}`);
  }
  const ids = new Set<string>();
  const blocks = raw.blocks.map((item): BlockSpec => {
    require(isRecord(item), "each block must be an object");
    const blockId = text(item.blockId, "blockId");
    require(/^[\w.-]+$/.test(blockId) && !ids.has(blockId), `blockId must be a unique simple name: ${blockId}`);
    ids.add(blockId);
    const source = text(item.source, `${blockId}: source`);
    require(source in sources, `${blockId}: unknown source ${source}`);
    require(Array.isArray(item.functions) && item.functions.length > 0, `${blockId}: functions required`);
    const functions = item.functions.map((f): Fn => {
      require(isRecord(f) && Array.isArray(f.cases) && f.cases.length > 0, `${blockId}: each function needs cases`);
      const file = text(f.file, `${blockId}: file`);
      require(/^lib\/[\w-]+\.js$/.test(file), `${blockId}: file must be lib/<name>.js`);
      const cases = f.cases.map((c): Case => {
        require(isRecord(c) && Array.isArray(c.args) && "expected" in c, `${blockId}: each case needs args and expected`);
        return { args: c.args, expected: c.expected };
      });
      return { file, name: text(f.name, `${blockId}: name`), params: typeof f.params === "string" ? f.params : "", doc: text(f.doc, `${blockId}: doc`), reference: text(f.reference, `${blockId}: reference`), cases };
    });
    const allowed = item.allowedPaths;
    require(Array.isArray(allowed) && allowed.every((p) => typeof p === "string"), `${blockId}: allowedPaths must be strings`);
    const allowedPaths = allowed.filter((p): p is string => typeof p === "string");
    require(functions.every((f) => allowedPaths.includes(f.file)), `${blockId}: every function file must be allowed`);
    return { blockId, source, task: text(item.task, `${blockId}: task`), allowedPaths, functions };
  });
  require(blocks.length > 0, "spec has no blocks");
  return { sources, blocks };
}

function moduleText(f: Fn, body: string): string {
  const doc = f.doc.split("\n").map((line) => ` * ${line}`).join("\n");
  return `/**\n${doc}\n */\nexport function ${f.name}(${f.params}) {\n  ${body}\n}\n`;
}

const STUB = "throw new Error(\"not implemented\");";

/** Runs in the block's workspace: imports each named file and compares every case structurally. */
const CHECK = `import path from "node:path";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
const cases = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
let failed = 0;
const show = (value) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? String(item) + "n" : item);
for (const fn of cases) {
  let mod;
  try { mod = await import(pathToFileURL(path.resolve(fn.file)).href); } catch (error) { console.log("FAIL import " + fn.file + ": " + error.message); failed += fn.cases.length; continue; }
  for (const c of fn.cases) {
    let got;
    try { got = mod[fn.name](...structuredClone(c.args)); } catch (error) { got = { threw: String(error && error.message) }; }
    if (!isDeepStrictEqual(got, c.expected)) { failed++; console.log("FAIL " + fn.name + show(c.args) + " got " + show(got) + " want " + show(c.expected)); }
  }
}
console.log(failed === 0 ? "PASS" : failed + " case(s) failed");
process.exitCode = failed === 0 ? 0 : 1;
`;

function writeSources(spec: Spec, out: string, body: (f: Fn) => string): void {
  for (const [name, about] of Object.entries(spec.sources)) {
    const dir = path.join(out, "sources", name);
    fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", private: true, type: "module" }, null, 2) + "\n");
    fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n\n${about}\n\nEach file in lib/ exports one function described by its doc comment. Plain JavaScript, no dependencies.\n`);
  }
  for (const block of spec.blocks) for (const f of block.functions) {
    fs.writeFileSync(path.join(out, "sources", block.source, f.file), moduleText(f, body(f)));
  }
}

function build(spec: Spec, out: string, seed: number, options: { provider: string; model: string; agentTemplate: string; timeoutMs?: number }): void {
  require(!fs.existsSync(out), `output already exists: ${out}`);
  writeSources(spec, out, () => STUB);
  const checks = path.join(out, "checks");
  fs.mkdirSync(checks);
  fs.writeFileSync(path.join(checks, "check.mjs"), CHECK);
  const blocks = spec.blocks.map((block) => {
    const casesFile = path.join(checks, `${block.blockId}.json`);
    fs.writeFileSync(casesFile, JSON.stringify(block.functions.map((f) => ({ file: f.file, name: f.name, cases: f.cases }))));
    return { blockId: block.blockId, source: path.join(out, "sources", block.source), task: block.task, check: [process.execPath, path.join(checks, "check.mjs"), casesFile], allowedPaths: block.allowedPaths };
  });
  const config = { seed, provider: options.provider, model: options.model, agentTemplate: options.agentTemplate, timeoutMs: options.timeoutMs ?? 900_000, subagents: { agents: { worker: { model: `${options.provider}/${options.model}`, tools: ["read", "grep", "find", "ls", "write", "edit"] } } }, blocks };
  fs.writeFileSync(path.join(out, "trial.json"), JSON.stringify(config, null, 2) + "\n");
}

function filesUnder(directory: string, base = directory): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) for (const [k, v] of filesUnder(full, base)) out.set(k, v);
    else out.set(path.relative(base, full), fs.readFileSync(full, "utf8"));
  }
  return out;
}

function runCheck(check: string[], cwd: string): { ok: boolean; output: string } {
  const [command, ...args] = check;
  require(command !== undefined, "empty check");
  const result = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 30_000 });
  return { ok: result.status === 0, output: `${result.stdout}${result.stderr}` };
}

/** Each check must fail on the pristine copy and pass once the reference is overlaid; the reference may touch only allowedPaths. */
function controls(spec: Spec): void {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "pi-trial-controls-"));
  try {
    const corpus = path.join(work, "corpus");
    build(spec, corpus, 0, { provider: "fake", model: "fake", agentTemplate: work });
    const references = path.join(work, "references");
    writeSources(spec, references, (f) => f.reference);
    const failures: string[] = [];
    for (const [index, block] of spec.blocks.entries()) {
      const workspace = path.join(work, `ws-${index}`);
      fs.cpSync(path.join(corpus, "sources", block.source), workspace, { recursive: true });
      const check = [process.execPath, path.join(corpus, "checks", "check.mjs"), path.join(corpus, "checks", `${block.blockId}.json`)];
      if (runCheck(check, workspace).ok) failures.push(`${block.blockId}: check passes on the pristine source`);
      const before = filesUnder(workspace);
      for (const f of block.functions) fs.copyFileSync(path.join(references, "sources", block.source, f.file), path.join(workspace, f.file));
      const after = filesUnder(workspace);
      const stray = [...after].filter(([k, v]) => before.get(k) !== v && !block.allowedPaths.includes(k)).map(([k]) => k);
      if (stray.length > 0) failures.push(`${block.blockId}: reference changes files outside allowedPaths: ${stray.join(", ")}`);
      const passed = runCheck(check, workspace);
      if (!passed.ok) failures.push(`${block.blockId}: reference fails its check\n${passed.output.trim()}`);
    }
    if (failures.length > 0) throw new Error(failures.join("\n"));
    console.log(`controls passed for ${spec.blocks.length} blocks`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  require(Number.isSafeInteger(parsed) && parsed > 0, `${name} must be a positive integer`);
  return parsed;
}

function argument(name: string, fallback?: string): string {
  const index = process.argv.indexOf(name);
  const value = index < 0 ? fallback : process.argv[index + 1];
  require(value !== undefined && value.length > 0, `${name} needs a value`);
  return value;
}

try {
  const mode = process.argv[2];
  if (mode === "controls") controls(readSpec(path.resolve(argument("--spec"))));
  else if (mode === "build") {
    const seed = Number(argument("--seed"));
    require(Number.isInteger(seed), "--seed must be an integer");
    build(readSpec(path.resolve(argument("--spec"))), path.resolve(argument("--out")), seed, {
      provider: argument("--provider", "FILL_IN"), model: argument("--model", "FILL_IN"), agentTemplate: argument("--agent-template", "FILL_IN"),
      timeoutMs: positiveInteger(argument("--timeout-ms", "900000"), "--timeout-ms"),
    });
  } else throw new Error("usage: node tools/trial-blocks.ts controls --spec <blocks.json> | build --spec <blocks.json> --out <new dir> --seed <n> [--provider p --model m --agent-template dir --timeout-ms n]");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
