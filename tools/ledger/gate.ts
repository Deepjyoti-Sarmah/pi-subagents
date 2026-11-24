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

/**
 * Why this tree is not approved, or null. The latest review of the tree decides. Reds and greens are the proof under
 * review, so whoever recorded one is an implementor. Mutants are not: reviewers run their own. Actor names are claims,
 * so this stops mistakes, not impersonation.
 */
function findReviewProblem(entries: Entry[], tree: string): string | null {
  const implementors = new Set(entries.filter((entry) => entry.kind === "red" || entry.kind === "green").map((entry) => entry.actor));
  const reviews = entries.filter(isCurrent).filter((entry) => entry.kind === "review");
  const position = reviews.findLastIndex((review) => review.tree === tree);
  const latest = reviews[position];
  if (latest === undefined) return "no review of this tree";
  if (latest.verdict !== "approve") return `the latest review of this tree, by ${latest.actor}, is a reject`;
  if (implementors.has(latest.actor)) return `the latest review of this tree is not independent: ${latest.actor} recorded a red or green`;
  return reviews.slice(position + 1).some((review) => review.verdict === "reject") ? "another tree of this ticket was rejected after this one was approved" : null;
}

/** Throws unless every label of the ticket is proven on the committed tree and that tree is approved. */
export function requireMergeable(ticket: string, all: Entry[]): void {
  const { commit, tree } = describeSubject();
  if (tree !== readCommittedTree(commit)) throw new Refusal("the working tree differs from the commit, so it is not what would be merged");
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

  const reviewProblem = findReviewProblem(entries, tree);
  if (reviewProblem !== null) problems.push(reviewProblem);
  for (const label of listSurvivors(entries)) problems.push(`mutant ${label} survived`);
  if (problems.length > 0) throw new Refusal(problems.join("; "));
  console.log(`ticket ${ticket}: every label has red then green on tree ${tree}, and an independent approval`);
}
