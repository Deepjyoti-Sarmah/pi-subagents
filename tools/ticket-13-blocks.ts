// Ticket 13's bigger blocks: each asks for 10 functions of one source instead of 2, drawn from the
// ticket 11 function pool. Writes docs/evidence/ticket-13-blocks/{blocks,pilot}.json; run once, commit the output.
import fs from "node:fs";
import path from "node:path";

interface Fn { file: string; name: string; params: string; doc: string; reference: string; cases: { args: unknown[]; expected: unknown }[] }
interface Block { blockId: string; source: string; task: string; allowedPaths: string[]; functions: Fn[] }
interface Spec { sources: Record<string, string>; blocks: Block[] }

const root = path.resolve(import.meta.dirname, "..");
const PER_BLOCK = 10;
const MAIN_PER_SOURCE = 20;
const PILOT_SOURCES = ["textkit", "numbers", "collections"];
const SEED = 13;

/** Ticket 11's n10 asked for "exact without overflow" yet expected a Number that is not exact; say Number and keep cases safe. */
function repair(f: Fn): Fn {
  if (f.name === "binomial") return {
    ...f,
    doc: "Binomial coefficient C(n, k) for integers 0 <= k, returned as a Number (not a BigInt); exact while the result is at most Number.MAX_SAFE_INTEGER; 0 when k > n.",
    cases: f.cases.map((c) => JSON.stringify(c.args) === "[60,30]" ? { args: [50, 25], expected: 126410606437752 } : c),
  };
  if (f.name === "factorial") return { ...f, doc: "n! for an integer 0 <= n <= 20, returned as a Number (not a BigInt); throw a RangeError for negatives." };
  return f;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(pool: Fn[], draw: () => number): Fn[] {
  const copy = [...pool];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(draw() * (i + 1));
    const a = copy[i];
    const b = copy[j];
    if (a === undefined || b === undefined) throw new Error("shuffle out of range");
    copy[i] = b;
    copy[j] = a;
  }
  return copy.slice(0, PER_BLOCK).sort((a, b) => a.file.localeCompare(b.file));
}

function block(blockId: string, source: string, functions: Fn[]): Block {
  const list = functions.map((f) => `- \`${f.name}\` in \`${f.file}\``).join("\n");
  return {
    blockId, source, functions, allowedPaths: functions.map((f) => f.file),
    task: `In this repository, implement these ${functions.length} functions, each exactly as its doc comment describes:\n${list}\nEach file currently throws 'not implemented'. Change only those ${functions.length} files.`,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

/** Reads ticket 11's spec; trial-blocks.ts validates it fully, so this only takes the fields used here. */
function readBase(file: string): Spec {
  const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!isRecord(raw) || !isRecord(raw.sources) || !Array.isArray(raw.blocks)) throw new Error("spec needs sources and blocks");
  const sources: Record<string, string> = {};
  for (const [name, about] of Object.entries(raw.sources)) sources[name] = text(about, `sources.${name}`);
  const blocks = raw.blocks.map((item: unknown): Block => {
    if (!isRecord(item) || !Array.isArray(item.functions)) throw new Error("bad block");
    const functions = item.functions.map((f: unknown): Fn => {
      if (!isRecord(f) || !Array.isArray(f.cases)) throw new Error("bad function");
      const cases = f.cases.map((c: unknown) => {
        if (!isRecord(c) || !Array.isArray(c.args)) throw new Error("bad case");
        const args: unknown[] = [...c.args];
        return { args, expected: c.expected };
      });
      return { file: text(f.file, "file"), name: text(f.name, "name"), params: text(f.params, "params"), doc: text(f.doc, "doc"), reference: text(f.reference, "reference"), cases };
    });
    return { blockId: text(item.blockId, "blockId"), source: text(item.source, "source"), task: text(item.task, "task"), allowedPaths: [], functions };
  });
  return { sources, blocks };
}

const base = readBase(path.join(root, "docs/evidence/ticket-11-blocks/blocks.json"));
const pools = new Map<string, Fn[]>();
for (const b of base.blocks) {
  const pool = pools.get(b.source) ?? [];
  for (const f of b.functions) if (!pool.some((g) => g.file === f.file)) pool.push(repair(f));
  pools.set(b.source, pool);
}
const draw = random(SEED);
const seen = new Set<string>();
function unique(pool: Fn[]): Fn[] {
  for (;;) {
    const chosen = pick(pool, draw);
    const key = chosen.map((f) => f.name).join(",");
    if (!seen.has(key)) {
      seen.add(key);
      return chosen;
    }
  }
}
const main: Block[] = [];
for (const [source, pool] of pools) {
  if (pool.length < PER_BLOCK) throw new Error(`${source} has only ${pool.length} functions`);
  for (let i = 1; i <= MAIN_PER_SOURCE; i++) main.push(block(`${source[0]}${String(i).padStart(2, "0")}`, source, unique(pool)));
}
const pilot = PILOT_SOURCES.map((source, i) => {
  const pool = pools.get(source);
  if (pool === undefined) throw new Error(`unknown pilot source ${source}`);
  return block(`pilot-${i + 1}`, source, unique(pool));
});
const out = path.join(root, "docs/evidence/ticket-13-blocks");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "blocks.json"), JSON.stringify({ sources: base.sources, blocks: main }, null, 2) + "\n");
fs.writeFileSync(path.join(out, "pilot.json"), JSON.stringify({ sources: base.sources, blocks: pilot }, null, 2) + "\n");
console.log(`wrote ${main.length} main and ${pilot.length} pilot blocks`);
