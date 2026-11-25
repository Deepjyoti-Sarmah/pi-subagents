// What one ledger entry holds and how it is sealed. Nothing here touches a disk.
import { createHash } from "node:crypto";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

export const Kind = Type.Union([Type.Literal("red"), Type.Literal("green"), Type.Literal("mutant"), Type.Literal("review")]);
export type Kind = Static<typeof Kind>;

export const Verdict = Type.Union([Type.Literal("approve"), Type.Literal("reject")]);
export type Verdict = Static<typeof Verdict>;

const Text = Type.String({ minLength: 1 });
const Hash = Type.String({ pattern: "^[0-9a-f]{64}$" });

/** The order of these fields is the order in which they are written. */
const firstFormat = {
  previousHash: Hash,
  time: Text,
  actor: Text,
  ticket: Text,
  kind: Kind,
  label: Text,
  expect: Type.Union([Type.String(), Type.Null()]),
  command: Type.Array(Type.String(), { minItems: 1 }),
  exitCode: Type.Integer(),
  commit: Text,
  tree: Text,
  outputHash: Hash,
};
const currentFormat = {
  version: Type.Literal(2),
  ...firstFormat,
  cwd: Type.String(),
  testFilesHash: Hash,
  verdict: Type.Union([Verdict, Type.Null()]),
};

/** Written before versions existed. Its tool accepted typed-in entries, so it is weaker evidence. */
const FirstEntry = Type.Object({ ...firstFormat, hash: Hash }, { additionalProperties: false });
const CurrentEntry = Type.Object({ ...currentFormat, hash: Hash }, { additionalProperties: false });
export type CurrentEntry = Static<typeof CurrentEntry>;
export type Entry = Static<typeof FirstEntry> | CurrentEntry;
export type Unsealed = Omit<CurrentEntry, "hash">;

export const GENESIS_HASH = "0".repeat(64);

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function isCurrent(entry: Entry): entry is CurrentEntry {
  return "version" in entry;
}

function hashFirstFormat(entry: Entry): string {
  return sha256(JSON.stringify([
    entry.previousHash, entry.time, entry.actor, entry.ticket, entry.kind, entry.label,
    entry.expect, entry.command, entry.exitCode, entry.outputHash, entry.commit, entry.tree,
  ]));
}

/** Every field of the schema is covered, so a field added later cannot be forgotten here. */
function hashCurrentFormat(entry: Unsealed): string {
  const fields = new Map(Object.entries(entry));
  return sha256(JSON.stringify(Object.keys(currentFormat).map((name) => [name, fields.get(name)])));
}

export function seal(entry: Unsealed): CurrentEntry {
  return { ...entry, hash: hashCurrentFormat(entry) };
}

export function isSealIntact(entry: Entry): boolean {
  return entry.hash === (isCurrent(entry) ? hashCurrentFormat(entry) : hashFirstFormat(entry));
}

export function serializeEntry(entry: Entry): string {
  const fields = new Map(Object.entries(entry));
  const names = [...Object.keys(isCurrent(entry) ? currentFormat : firstFormat), "hash"];
  return JSON.stringify(Object.fromEntries(names.map((name) => [name, fields.get(name)])));
}

/** Any other way to write the same values is refused: what a reader of the file sees must be what was checked. */
export function parseEntry(line: string): Entry | null {
  try {
    const value: unknown = JSON.parse(line);
    const isEntry = Value.Check(CurrentEntry, value) || Value.Check(FirstEntry, value);
    return isEntry && serializeEntry(value) === line ? value : null;
  } catch {
    return null;
  }
}
