// Reads the journal as its documented format says, independently of the code that writes it.
import fs from "node:fs";
import path from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const Line = Type.Object({
  seq: Type.Integer(),
  prev: Type.Optional(Type.String()),
  type: Type.String(),
  run: Type.Optional(Type.String()),
  ending: Type.Optional(Type.Object({ state: Type.String(), reason: Type.Optional(Type.String()) })),
  privateFileRemovalFailure: Type.Optional(Type.Object({ code: Type.String() })),
  claim: Type.Optional(Type.Object({ summary: Type.String() })),
  process: Type.Optional(Type.Object({ pid: Type.Integer() })),
  event: Type.Optional(Type.String()),
});
export type Line = Static<typeof Line>;

export function parseLine(text: string): Line {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(Line, value)) throw new Error(`not a journal record: ${text}`);
  return value;
}

export const parseLines = (text: string): Line[] => text.split("\n").filter(Boolean).map(parseLine);

/** The only segment of a state directory. */
export function journalFile(stateDir: string): string {
  const dir = path.join(stateDir, "journal");
  const [name, ...others] = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  if (name === undefined || others.length > 0) throw new Error("expected exactly one journal segment");
  return path.join(dir, name);
}

/** The states of the ending records of a run. */
export const endings = (text: string, id: string): string[] =>
  parseLines(text).filter((line) => line.run === id && line.type === "run_ended").map((line) => line.ending?.state ?? "");
