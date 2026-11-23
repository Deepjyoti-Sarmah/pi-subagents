// Append-only evidence ledger. See INTEGRITY.md for what it does and does not prove.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const Kind = Type.Union([Type.Literal("red"), Type.Literal("green"), Type.Literal("mutant"), Type.Literal("review")]);
type Kind = Static<typeof Kind>;

const Hash = Type.String({ pattern: "^[0-9a-f]{64}$" });
const Entry = Type.Object(
  {
    previousHash: Hash,
    time: Type.String({ minLength: 1 }),
    actor: Type.String({ minLength: 1 }),
    ticket: Type.String({ minLength: 1 }),
    kind: Kind,
    label: Type.String({ minLength: 1 }),
    expect: Type.Union([Type.String(), Type.Null()]),
    command: Type.Array(Type.String(), { minItems: 1 }),
    exitCode: Type.Integer(),
    outputHash: Hash,
    commit: Type.String({ minLength: 1 }),
    tree: Type.String({ minLength: 1 }),
    hash: Hash,
  },
  { additionalProperties: false },
);
type Entry = Static<typeof Entry>;

type LedgerReading = { ok: true; entries: Entry[] } | { ok: false; problem: string };

const GENESIS_HASH = "0".repeat(64);
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

class Refusal extends Error {}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function hashEntry(entry: Omit<Entry, "hash">): string {
  return sha256(JSON.stringify([
    entry.previousHash, entry.time, entry.actor, entry.ticket, entry.kind, entry.label,
    entry.expect, entry.command, entry.exitCode, entry.outputHash, entry.commit, entry.tree,
  ]));
}

function readGit(args: string[], environment: NodeJS.ProcessEnv = process.env): string {
  const result = spawnSync("git", args, { encoding: "utf8", env: environment });
  if (result.status !== 0) throw new Refusal(`git ${args[0] ?? ""} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** The whole working tree, including uncommitted and untracked files, without touching the real index. */
function hashWorkingTree(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-index-"));
  try {
    const environment = { ...process.env, GIT_INDEX_FILE: path.join(directory, "index") };
    const top = readGit(["rev-parse", "--show-toplevel"]);
    readGit(["-C", top, "add", "-A"], environment);
    return readGit(["write-tree"], environment);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** One ledger is shared by every worktree of the repository. */
function locateLedger() {
  const directory = path.join(path.resolve(readGit(["rev-parse", "--git-common-dir"])), "evidence");
  return { directory, file: path.join(directory, "ledger.jsonl"), lock: path.join(directory, "lock"), outputs: path.join(directory, "outputs") };
}

function parseEntry(line: string): Entry | null {
  try {
    const value: unknown = JSON.parse(line);
    return Value.Check(Entry, value) ? value : null;
  } catch {
    return null;
  }
}

function readVerifiedLedger(): LedgerReading {
  const { file, outputs } = locateLedger();
  if (!fs.existsSync(file)) return { ok: true, entries: [] };
  const text = fs.readFileSync(file, "utf8");
  if (text !== "" && !text.endsWith("\n")) return { ok: false, problem: "the last entry is incomplete" };
  const entries: Entry[] = [];
  let previousHash = GENESIS_HASH;
  for (const [index, line] of text.split("\n").slice(0, -1).entries()) {
    const entry = parseEntry(line);
    const position = `entry ${index + 1}`;
    if (entry === null) return { ok: false, problem: `${position} is malformed` };
    if (entry.previousHash !== previousHash) return { ok: false, problem: `${position} does not follow the entry before it` };
    if (entry.hash !== hashEntry(entry)) return { ok: false, problem: `${position} was altered` };
    const output = path.join(outputs, entry.outputHash);
    if (!fs.existsSync(output) || sha256(fs.readFileSync(output)) !== entry.outputHash) return { ok: false, problem: `${position}: stored output is missing or altered` };
    entries.push(entry);
    previousHash = entry.hash;
  }
  return { ok: true, entries };
}

function requireVerifiedEntries(): Entry[] {
  const reading = readVerifiedLedger();
  if (!reading.ok) throw new Refusal(`ledger is broken: ${reading.problem}`);
  return reading.entries;
}

function writeDurably(file: string, data: string | Buffer, flag: "a" | "w"): void {
  const descriptor = fs.openSync(file, flag, 0o600);
  try {
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function requireOption(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "") throw new Refusal(`--${name} is required`);
  return value;
}

function explainUnacceptableRun(kind: Kind, exitCode: number, output: string, expect: string | null, tree: string, earlier: Entry[]): string | null {
  switch (kind) {
    case "green":
    case "review":
      return exitCode === 0 ? null : `a ${kind} run must exit 0, got ${exitCode}`;
    case "red":
    case "mutant": {
      if (expect === null) return `a ${kind} run needs --expect, the stated reason for failing`;
      if (exitCode === 0) return `a ${kind} run must fail, but the command passed`;
      if (!output.includes(expect)) return `the command failed, but not for the stated reason (${expect})`;
      const lastGreen = earlier.findLast((entry) => entry.kind === "green");
      if (kind === "mutant" && lastGreen?.tree === tree) return "the tree equals the last green tree, so no mutation was applied";
      return null;
    }
  }
}

function describeSubject() {
  return { commit: readGit(["rev-parse", "HEAD"]), tree: hashWorkingTree() };
}

/** Runs the command, then re-enters this file under a kernel lock to append what happened. */
function recordRun(args: string[]): void {
  const separator = args.indexOf("--");
  if (separator < 0) throw new Refusal("put the command after --");
  const { values } = parseArgs({
    args: args.slice(0, separator),
    options: { actor: { type: "string" }, ticket: { type: "string" }, kind: { type: "string" }, label: { type: "string" }, expect: { type: "string" } },
  });
  const command = args.slice(separator + 1);
  const [program, ...programArguments] = command;
  if (program === undefined) throw new Refusal("no command given");
  if (!Value.Check(Kind, values.kind)) throw new Refusal("--kind must be red, green, mutant or review");
  const kind = values.kind;
  const expect = values.expect ?? null;

  const before = describeSubject();
  const result = spawnSync(program, programArguments, { maxBuffer: MAX_OUTPUT_BYTES });
  if (result.error !== undefined) throw new Refusal(`the command could not run: ${result.error.message}`);
  if (result.status === null) throw new Refusal(`the command was killed by ${result.signal}`);
  const output = Buffer.concat([result.stdout, result.stderr]);
  process.stdout.write(output);
  const after = describeSubject();
  if (after.tree !== before.tree || after.commit !== before.commit) throw new Refusal("the tree changed while the command ran, so the result describes no single tree");

  const problem = explainUnacceptableRun(kind, result.status, output.toString("utf8"), expect, after.tree, requireVerifiedEntries());
  if (problem !== null) throw new Refusal(problem);

  const draft = {
    time: new Date().toISOString(),
    actor: requireOption(values.actor, "actor"),
    ticket: requireOption(values.ticket, "ticket"),
    kind,
    label: requireOption(values.label, "label"),
    expect,
    command,
    exitCode: result.status,
    ...after,
  };
  const { directory, lock, outputs } = locateLedger();
  fs.mkdirSync(outputs, { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const outputHash = sha256(output);
  writeDurably(path.join(outputs, outputHash), output, "w");
  const appended = spawnSync("flock", [lock, process.execPath, import.meta.filename, "append-under-lock"], { input: JSON.stringify({ ...draft, outputHash }), encoding: "utf8" });
  process.stdout.write(appended.stdout);
  if (appended.status !== 0) throw new Refusal(`append failed: ${appended.stderr}`);
}

const Draft = Type.Omit(Entry, ["previousHash", "hash"], { additionalProperties: false });

function appendUnderLock(): void {
  const draft: unknown = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!Value.Check(Draft, draft)) throw new Refusal("malformed draft");
  const entries = requireVerifiedEntries();
  const unsealed = { previousHash: entries.at(-1)?.hash ?? GENESIS_HASH, ...draft };
  const entry: Entry = { ...unsealed, hash: hashEntry(unsealed) };
  const { directory, file } = locateLedger();
  writeDurably(file, JSON.stringify(entry) + "\n", "a");
  const descriptor = fs.openSync(directory, "r");
  fs.fsyncSync(descriptor);
  fs.closeSync(descriptor);
  console.log(`ledger entry ${entries.length + 1} ${entry.hash}`);
}

function verifyLedger(args: string[]): void {
  const { values } = parseArgs({ args, options: { contains: { type: "string" } } });
  const entries = requireVerifiedEntries();
  if (values.contains !== undefined && !entries.some((entry) => entry.hash === values.contains)) throw new Refusal("a previously saved head is missing: entries were removed or rewritten");
  console.log(`ledger ok: ${entries.length} entries`);
}

function printHead(): void {
  console.log(requireVerifiedEntries().at(-1)?.hash ?? GENESIS_HASH);
}

function requireRedBeforeGreen(args: string[]): void {
  const { values } = parseArgs({ args, options: { ticket: { type: "string" } } });
  const ticket = requireOption(values.ticket, "ticket");
  const entries = requireVerifiedEntries().filter((entry) => entry.ticket === ticket && (entry.kind === "red" || entry.kind === "green"));
  if (entries.length === 0) throw new Refusal(`ticket ${ticket} has no evidence`);
  const missing = [...new Set(entries.map((entry) => entry.label))].filter((label) => {
    const runs = entries.filter((entry) => entry.label === label);
    const firstRed = runs.find((entry) => entry.kind === "red");
    const last = runs.at(-1);
    return firstRed === undefined || last?.kind !== "green" || last.tree === firstRed.tree || JSON.stringify(last.command) !== JSON.stringify(firstRed.command);
  });
  if (missing.length > 0) throw new Refusal(`no red followed by a green of the same command on a changed tree: ${missing.join(", ")}`);
  console.log(`ticket ${ticket}: every label has red then green`);
}

function runCommand(command: string | undefined, args: string[]): void {
  switch (command) {
    case "run": return recordRun(args);
    case "append-under-lock": return appendUnderLock();
    case "verify": return verifyLedger(args);
    case "head": return printHead();
    case "gate": return requireRedBeforeGreen(args);
    default: throw new Refusal("usage: ledger.ts run|verify|head|gate");
  }
}

try {
  runCommand(process.argv[2], process.argv.slice(3));
} catch (error) {
  console.error(error instanceof Refusal ? `refused: ${error.message}` : error);
  process.exitCode = 1;
}
