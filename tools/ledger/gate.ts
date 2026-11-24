// Decides whether the recorded evidence supports merging the code that is checked out now.
import { type CurrentEntry, type Entry, isCurrent } from "./entry.ts";
import { Refusal } from "./refusal.ts";
import { describeSubject, parseTestFiles, readCommittedTree } from "./repository.ts";
import { readStored } from "./store.ts";

function runsSameCommand(a: CurrentEntry, b: Entry): boolean {
  return JSON.stringify(a.command) === JSON.stringify(b.command) && (!isCurrent(b) || a.cwd === b.cwd);
}

/** The green that proves this label on the gated tree, or why there is none. */
function findProof(runs: Entry[], tree: string): CurrentEntry | string {
  const green = runs.at(-1);
  if (green === undefined || green.kind !== "green" || !isCurrent(green)) return "its last run is not a green";
  if (green.tree !== tree) return "its last green ran on another tree";
  const hasRed = runs.some((run) => run.kind === "red" && run.tree !== green.tree && runsSameCommand(green, run));
  return hasRed ? green : "no earlier red of the same command in the same directory on a different tree";
}

/** Test files that existed at a red and are not the same at the green. Old entries did not record them. */
function listChangedTests(runs: Entry[], green: CurrentEntry): string[] {
  const now = parseTestFiles(readStored(green.testFilesHash));
  return runs.filter((run) => run.kind === "red").flatMap((red) => {
    if (!isCurrent(red)) return ["(test files unknown: red recorded in the old format)"];
    return Object.entries(parseTestFiles(readStored(red.testFilesHash))).filter(([name, blob]) => now[name] !== blob).map(([name]) => name);
  });
}

function listSurvivors(entries: Entry[]): string[] {
  const latest = new Map<string, Entry>();
  for (const entry of entries) if (entry.kind === "mutant") latest.set(JSON.stringify([entry.label, entry.command, isCurrent(entry) ? entry.cwd : ""]), entry);
  return [...latest.values()].filter((entry) => entry.exitCode === 0).map((entry) => entry.label);
}

/** Actor names are claims, so this stops mistakes, not impersonation. */
function findApproval(entries: Entry[], tree: string): number {
  const implementors = new Set(entries.filter((entry) => entry.kind === "red" || entry.kind === "green").map((entry) => entry.actor));
  return entries.findLastIndex((entry) => isCurrent(entry) && entry.verdict === "approve" && entry.tree === tree && !implementors.has(entry.actor));
}

function findRejection(entries: Entry[]): number {
  return entries.findLastIndex((entry) => isCurrent(entry) && entry.verdict === "reject");
}

/** Throws unless every label of the ticket is proven on the committed tree and nothing blocks it. */
export function requireMergeable(ticket: string, all: Entry[]): void {
  const { tree } = describeSubject();
  if (tree !== readCommittedTree()) throw new Refusal("the working tree differs from the commit, so it is not what would be merged");
  const entries = all.filter((entry) => entry.ticket === ticket);
  const runs = entries.filter((entry) => entry.kind === "red" || entry.kind === "green");
  if (runs.length === 0) throw new Refusal(`ticket ${ticket} has no evidence`);

  const problems: string[] = [];
  const changedTests = new Set<string>();
  for (const label of new Set(runs.map((run) => run.label))) {
    const ofLabel = runs.filter((run) => run.label === label);
    const proof = findProof(ofLabel, tree);
    if (typeof proof === "string") problems.push(`${label}: ${proof}`);
    else for (const name of listChangedTests(ofLabel, proof)) changedTests.add(name);
  }
  for (const name of changedTests) console.log(`changed between red and green: ${name}`);

  const approval = findApproval(entries, tree);
  const rejection = findRejection(entries);
  if (changedTests.size > 0 && approval < 0) problems.push("tests changed between red and green, and nobody but the implementor approved this tree");
  if (rejection > approval) problems.push("a rejecting review has no later approval of this tree by anyone but the implementor");
  for (const label of listSurvivors(entries)) problems.push(`mutant ${label} survived`);
  if (problems.length > 0) throw new Refusal(problems.join("; "));
  console.log(`ticket ${ticket}: every label has red then green on tree ${tree}; ${approval < 0 ? "not reviewed" : "approved"}`);
}
