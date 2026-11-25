// The files of the ledger: locking, durable writes, and reading back with every hash checked.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type Entry, GENESIS_HASH, isCurrent, isSealIntact, parseEntry, seal, serializeEntry, sha256, type Unsealed } from "./entry.ts";
import { Refusal } from "./refusal.ts";
import { locateEvidenceDirectory } from "./repository.ts";

type Reading = { ok: true; entries: Entry[] } | { ok: false; problem: string };
export type Draft = Omit<Unsealed, "previousHash">;

function locate() {
  const directory = locateEvidenceDirectory();
  return { directory, file: path.join(directory, "ledger.jsonl"), lock: path.join(directory, "lock"), outputs: path.join(directory, "outputs") };
}

/** flock(2) belongs to the open file, so it stays ours after the helper that took it exits, and the kernel drops it if we die. */
function holdingLock<T>(mode: "shared" | "exclusive", action: () => T): T {
  const { directory, lock } = locate();
  if (mode === "shared" && !fs.existsSync(lock)) return action();
  if (mode === "exclusive") fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const descriptor = fs.openSync(lock, mode === "shared" ? "r" : "a", 0o600);
  try {
    const taken = spawnSync("flock", [mode === "shared" ? "-s" : "-x", "3"], { stdio: ["ignore", "ignore", "pipe", descriptor], encoding: "utf8" });
    if (taken.status !== 0) throw new Refusal(`the ledger could not be locked: ${taken.error?.message ?? taken.stderr}`);
    return action();
  } finally {
    fs.closeSync(descriptor);
  }
}

function syncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function isStored(hash: string): boolean {
  const file = path.join(locate().outputs, hash);
  return fs.existsSync(file) && sha256(fs.readFileSync(file)) === hash;
}

/** Stored output is never reopened for writing: a failed write must not damage earlier evidence. */
export function storeOutput(data: string | Buffer): string {
  const { outputs } = locate();
  fs.mkdirSync(outputs, { recursive: true, mode: 0o700 });
  const hash = sha256(data);
  if (isStored(hash)) return hash;
  const temporary = path.join(outputs, `.${hash}.${process.pid}`);
  try {
    fs.writeFileSync(temporary, data, { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temporary, path.join(outputs, hash));
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  syncDirectory(outputs);
  return hash;
}

export function readStored(hash: string): string {
  return fs.readFileSync(path.join(locate().outputs, hash), "utf8");
}

function explainBrokenEntry(entry: Entry, previous: Entry | undefined): string | null {
  if (entry.previousHash !== (previous?.hash ?? GENESIS_HASH)) return "does not follow the entry before it";
  if (previous !== undefined && isCurrent(previous) && !isCurrent(entry)) return "is in the old format, whose tool accepted typed-in entries, but follows a new one";
  if (!isSealIntact(entry)) return "was altered";
  const hashes = isCurrent(entry) ? [entry.outputHash, entry.testFilesHash] : [entry.outputHash];
  return hashes.every(isStored) ? null : "has stored output that is missing or altered";
}

function readLedger(): Reading {
  const { file } = locate();
  if (!fs.existsSync(file)) return { ok: true, entries: [] };
  const text = fs.readFileSync(file, "utf8");
  if (text !== "" && !text.endsWith("\n")) return { ok: false, problem: "the last entry is incomplete" };
  const entries: Entry[] = [];
  for (const [index, line] of text.split("\n").slice(0, -1).entries()) {
    const entry = parseEntry(line);
    if (entry === null) return { ok: false, problem: `entry ${index + 1} is malformed` };
    const problem = explainBrokenEntry(entry, entries.at(-1));
    if (problem !== null) return { ok: false, problem: `entry ${index + 1} ${problem}` };
    entries.push(entry);
  }
  return { ok: true, entries };
}

function requireIntactLedger(): Entry[] {
  const reading = readLedger();
  if (!reading.ok) throw new Refusal(`ledger is broken: ${reading.problem}`);
  return reading.entries;
}

export function readEntries(): Entry[] {
  return holdingLock("shared", requireIntactLedger);
}

/** Only ever opened for appending; a write that fails part way is cut off again. */
function appendLine(file: string, line: string): void {
  const descriptor = fs.openSync(file, "a", 0o600);
  const size = fs.fstatSync(descriptor).size;
  try {
    fs.writeFileSync(descriptor, line);
    fs.fsyncSync(descriptor);
  } catch (error) {
    fs.ftruncateSync(descriptor, size);
    throw error;
  } finally {
    fs.closeSync(descriptor);
  }
}

/** `accept` sees the entries the new one will follow and may refuse by throwing. */
export function appendEntry(draft: Draft, accept: (earlier: Entry[]) => void): { position: number; hash: string } {
  return holdingLock("exclusive", () => {
    const earlier = requireIntactLedger();
    accept(earlier);
    const entry = seal({ ...draft, previousHash: earlier.at(-1)?.hash ?? GENESIS_HASH });
    const { directory, file } = locate();
    appendLine(file, `${serializeEntry(entry)}\n`);
    syncDirectory(directory);
    return { position: earlier.length + 1, hash: entry.hash };
  });
}
