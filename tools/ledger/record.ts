// Runs a command and records what it did. The result comes from the run alone, never from input.
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { Value } from "typebox/value";
import { type Entry, Kind, Verdict } from "./entry.ts";
import { Refusal, requireOption } from "./refusal.ts";
import { describeSubject, listTestFiles, readDirectoryInRepository, type Subject } from "./repository.ts";
import { appendEntry, readEntries, storeOutput } from "./store.ts";

type Claim = { actor: string; ticket: string; label: string; kind: Kind; expect: string | null; verdict: Verdict | null };
type Outcome = { exitCode: number; output: Buffer };

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const COULD_NOT_RUN = [126, 127]; // how a shell reports a command it cannot execute or find

function parseClaim(args: string[]): Claim {
  const { values } = parseArgs({
    args,
    options: { actor: { type: "string" }, ticket: { type: "string" }, kind: { type: "string" }, label: { type: "string" }, expect: { type: "string" }, verdict: { type: "string" } },
  });
  const { kind, verdict } = values;
  if (!Value.Check(Kind, kind)) throw new Refusal("--kind must be red, green, mutant or review");
  const mustFail = kind === "red" || kind === "mutant";
  if (!mustFail && values.expect !== undefined) throw new Refusal(`--expect does not apply to ${kind}`);
  if (kind !== "review" && verdict !== undefined) throw new Refusal(`--verdict does not apply to ${kind}`);
  if (kind === "review" && !Value.Check(Verdict, verdict)) throw new Refusal("a review needs --verdict approve or reject");
  return {
    actor: requireOption(values.actor, "actor"),
    ticket: requireOption(values.ticket, "ticket"),
    label: requireOption(values.label, "label"),
    kind,
    expect: mustFail ? requireOption(values.expect, "expect") : null,
    verdict: Value.Check(Verdict, verdict) ? verdict : null,
  };
}

function runCommand(program: string, args: string[]): Outcome {
  const result = spawnSync(program, args, { maxBuffer: MAX_OUTPUT_BYTES });
  if (result.error !== undefined) throw new Refusal(`the command could not run: ${result.error.message}`);
  if (result.status === null) throw new Refusal(`the command was killed by ${result.signal}`);
  const output = Buffer.concat([result.stdout, result.stderr]);
  process.stdout.write(output);
  return { exitCode: result.status, output };
}

function requireStatedFailure({ kind, expect }: Claim, { exitCode, output }: Outcome): void {
  if (exitCode === 0) throw new Refusal(`a ${kind} run must fail, but the command passed`);
  if (expect === null || !output.includes(expect)) throw new Refusal(`the command failed, but not for the stated reason (${expect})`);
}

function requireAcceptableOutcome(claim: Claim, outcome: Outcome): void {
  const { exitCode } = outcome;
  if (COULD_NOT_RUN.includes(exitCode)) throw new Refusal(`exit ${exitCode} means a command could not be executed, which shows nothing about the code`);
  switch (claim.kind) {
    case "green":
      if (exitCode !== 0) throw new Refusal(`a green run must exit 0, got ${exitCode}`);
      return;
    case "review":
      if (claim.verdict === "approve" && exitCode !== 0) throw new Refusal(`an approving review must exit 0, got ${exitCode}`);
      return;
    case "red":
      return requireStatedFailure(claim, outcome);
    case "mutant":
      if (exitCode !== 0) requireStatedFailure(claim, outcome); // a survivor is recorded: the gate must see it
      return;
  }
}

function requireMutation(ticket: string, subject: Subject, earlier: Entry[]): void {
  const greens = earlier.filter((entry) => entry.ticket === ticket && entry.kind === "green");
  if (greens.length === 0) throw new Refusal(`ticket ${ticket} has no green run to mutate`);
  if (greens.some((entry) => entry.tree === subject.tree)) throw new Refusal("the tree equals a green tree, so no mutation was applied");
}

/** The lock is taken only for the append, so long commands do not hold up other agents. */
export function recordRun(args: string[]): void {
  const separator = args.indexOf("--");
  const [program, ...programArguments] = separator < 0 ? [] : args.slice(separator + 1);
  if (program === undefined) throw new Refusal("put the command after --");
  const claim = parseClaim(args.slice(0, separator));
  readEntries(); // a broken ledger is reported before the command runs, not after

  const subject = describeSubject();
  const outcome = runCommand(program, programArguments);
  const after = describeSubject();
  if (after.tree !== subject.tree || after.commit !== subject.commit) throw new Refusal("the tree or commit changed while the command ran, so the result describes no single tree");
  requireAcceptableOutcome(claim, outcome);

  const draft = {
    version: 2 as const,
    time: new Date().toISOString(),
    ...claim,
    command: [program, ...programArguments],
    cwd: readDirectoryInRepository(),
    exitCode: outcome.exitCode,
    outputHash: storeOutput(outcome.output),
    testFilesHash: storeOutput(JSON.stringify(listTestFiles(subject.tree))),
    ...subject,
  };
  const { position, hash } = appendEntry(draft, (earlier) => {
    if (claim.kind === "mutant") requireMutation(claim.ticket, subject, earlier);
  });
  console.log(`ledger entry ${position} ${hash}`);
  if (claim.kind === "mutant" && outcome.exitCode === 0) {
    console.error("mutant survived: recorded, and the gate is closed until the same mutant is caught");
    process.exitCode = 1;
  }
}
