import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CHECK, assertPasses, assertRefused, change, commit, createRepository, gate, ledgerFile, record, recordRedThenGreenAfterRed, review, runLedger } from "../support/ledger.ts";

// Written by the tool at commit 7b43d35, in the format that had no version.
const OLD_ENTRY = '{"previousHash":"0000000000000000000000000000000000000000000000000000000000000000","time":"2026-11-24T00:40:08.947Z","actor":"a","ticket":"01","kind":"green","label":"c1","expect":null,"command":["printf","v1 output"],"exitCode":0,"commit":"aa12219fe5363b364b4cb967f8dd7cb20047dc69","tree":"280b4ac39ef6f52cd54e247d63c17b6e6b17e29f","outputHash":"a6935f9789f3b2e7e2d44ffa7b019261f55d1a56e4d3e9872054bfb4102e2ed6","hash":"aefb43e2db1f8e2f3e619dee82bc55fcaa0e3dca09665f18f6d234e2dea1f8ee"}';

function installOldLedger(repo: string, text: string): void {
  change(repo, ".git/evidence/outputs/a6935f9789f3b2e7e2d44ffa7b019261f55d1a56e4d3e9872054bfb4102e2ed6", "v1 output");
  fs.writeFileSync(ledgerFile(repo), text);
}

test("entries in the old format stay readable and can be followed by new ones", (t) => {
  const repo = createRepository(t);
  installOldLedger(repo, `${OLD_ENTRY}\n`);
  assert.match(runLedger(repo, "verify").output, /ledger ok: 1 entries/);
  assertPasses(record(repo, "green", "true"));
  assert.match(runLedger(repo, "verify").output, /ledger ok: 2 entries/);
  const text = fs.readFileSync(ledgerFile(repo), "utf8");
  fs.writeFileSync(ledgerFile(repo), text.replace('"exitCode":0', '"exitCode":1'));
  assertRefused(runLedger(repo, "verify"));
});

function sealOldEntry(previousHash: string, kind: string): string {
  const entry = { previousHash, time: "t", actor: "a", ticket: "01", kind, label: "c1", expect: kind === "red" ? "not fixed" : null, command: ["sh", "-c", CHECK], exitCode: kind === "red" ? 1 : 0, commit: "c", tree: kind === "red" ? "t" : "62d18f9805d12dde005fc30f21b804d7344c9c39", outputHash: "a6935f9789f3b2e7e2d44ffa7b019261f55d1a56e4d3e9872054bfb4102e2ed6" };
  const hash = createHash("sha256").update(JSON.stringify([previousHash, entry.time, entry.actor, entry.ticket, entry.kind, entry.label, entry.expect, entry.command, entry.exitCode, entry.outputHash, entry.commit, entry.tree])).digest("hex");
  return JSON.stringify({ ...entry, hash });
}

test("an old-format entry after a new one is refused, because the old tool accepted typed-in entries", (t) => {
  const repo = createRepository(t);
  installOldLedger(repo, `${sealOldEntry("0".repeat(64), "red")}\n`);
  assertPasses(runLedger(repo, "verify"));
  fs.rmSync(ledgerFile(repo));
  assertPasses(record(repo, "green", "true"));
  const head = runLedger(repo, "head").output.trim();
  fs.appendFileSync(ledgerFile(repo), `${sealOldEntry(head, "red")}\n`);
  assertRefused(runLedger(repo, "verify"));
});

test("an old-format red needs an independent approval and an old-format green never counts", (t) => {
  const repo = createRepository(t);
  const red = sealOldEntry("0".repeat(64), "red");
  installOldLedger(repo, `${red}\n`);
  const head = runLedger(repo, "head").output.trim();
  installOldLedger(repo, `${red}\n${sealOldEntry(head, "green")}\n`);
  assertPasses(review(repo, "reviewer", "approve"));
  assertRefused(gate(repo));
  recordRedThenGreenAfterRed(repo);
  const refused = gate(repo);
  assertRefused(refused);
  assert.match(refused.output, /test files unknown/);
  assertPasses(review(repo, "reviewer", "approve"));
  assertPasses(gate(repo));
});

/** The text of a ledger, and how its one line is written by the tool. */
function installOneEntry(repo: string, format: string): string {
  if (format === "old") installOldLedger(repo, `${OLD_ENTRY}\n`);
  else assertPasses(record(repo, "green", "true"));
  assertPasses(runLedger(repo, "verify"));
  return fs.readFileSync(ledgerFile(repo), "utf8").trimEnd();
}

test("a line that is not written exactly as the tool writes it is refused, in both formats", (t) => {
  for (const format of ["old", "new"]) {
    const repo = createRepository(t);
    const line = installOneEntry(repo, format);
    const [, firstField = "", rest = ""] = /^\{("[^,]*"?[^,]*),(.*)\}$/.exec(line) ?? [];
    const variants = {
      "duplicate key": line.replace("{", '{"exitCode":9,'),
      "space inside": line.replace(":", ": "),
      "space before": ` ${line}`,
      "space after": `${line} `,
      "carriage return": `${line}\r`,
      "another key order": `{${rest},${firstField}}`,
      "an escaped letter": line.replace('"green"', `"${"\\"}u0067reen"`),
      "another number": line.replace('"exitCode":0', '"exitCode":0e0'),
    };
    for (const [name, text] of Object.entries(variants)) {
      assert.notEqual(text, line);
      fs.writeFileSync(ledgerFile(repo), `${text}\n`);
      const result = runLedger(repo, "verify");
      assertRefused(result);
      assert.match(result.output, /entry 1 is malformed/, `${format}: ${name}`);
    }
    fs.writeFileSync(ledgerFile(repo), `${line}\n`);
    assertPasses(runLedger(repo, "verify"));
  }
});

test("an unknown property is refused, in both formats", (t) => {
  for (const format of ["old", "new"]) {
    const repo = createRepository(t);
    const line = installOneEntry(repo, format);
    fs.writeFileSync(ledgerFile(repo), `${line.replace(/\}$/, ',"note":"x"}')}\n`);
    const result = runLedger(repo, "verify");
    assertRefused(result);
    assert.match(result.output, /entry 1 is malformed/);
  }
});

test("an old-format red or green makes its actor an implementor", (t) => {
  for (const kind of ["red", "green"]) {
    const repo = createRepository(t);
    installOldLedger(repo, `${sealOldEntry("0".repeat(64), kind)}\n`);
    assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
    recordRedThenGreenAfterRed(repo);
    assertPasses(review(repo, "a", "approve"));
    const refused = gate(repo);
    assertRefused(refused);
    assert.match(refused.output, /not independent: a recorded a red or green/);
    assertPasses(review(repo, "reviewer", "approve"));
    assertPasses(gate(repo));
  }
});

test("an old-format entry whose output is missing or altered is refused", (t) => {
  const repo = createRepository(t);
  installOldLedger(repo, `${OLD_ENTRY}\n`);
  assertPasses(runLedger(repo, "verify"));
  const [, outputHash = ""] = /"outputHash":"([0-9a-f]+)"/.exec(OLD_ENTRY) ?? [];
  const output = path.join(repo, ".git/evidence/outputs", outputHash);
  for (const damage of [() => fs.writeFileSync(output, "altered"), () => fs.rmSync(output)]) {
    damage();
    const result = runLedger(repo, "verify");
    assertRefused(result);
    assert.match(result.output, /entry 1 has stored output that is missing or altered/);
  }
});

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** What someone who can write the file could make of an entry: every hash in it is right. */
function reseal(line: string, changes: Record<string, unknown>): string {
  const entry: unknown = JSON.parse(line);
  assert.ok(typeof entry === "object" && entry !== null);
  const fields = Object.entries({ ...entry, ...changes }).filter(([name]) => name !== "hash");
  return JSON.stringify({ ...Object.fromEntries(fields), hash: sha256(JSON.stringify(fields)) });
}

test("an entry with a value outside its format is refused even when its hash is right", (t) => {
  const repo = createRepository(t);
  assertPasses(record(repo, "green", "true"));
  const line = fs.readFileSync(ledgerFile(repo), "utf8").trimEnd();
  fs.writeFileSync(ledgerFile(repo), `${reseal(line, { label: "c2" })}\n`);
  assertPasses(runLedger(repo, "verify"));
  for (const changes of [{ version: 3 }, { verdict: "maybe" }, { cwd: 1 }, { testFilesHash: "x" }, { kind: "blue" }, { label: "" }, { command: [] }, { exitCode: 0.5 }]) {
    fs.writeFileSync(ledgerFile(repo), `${reseal(line, changes)}\n`);
    const result = runLedger(repo, "verify");
    assertRefused(result);
    assert.match(result.output, /entry 1 is malformed/);
  }
});

test("a stored list of test files that is not one is refused", (t) => {
  for (const text of ["[1]", '{"a.test.ts":1}', "null"]) {
    const repo = createRepository(t);
    assertPasses(record(repo, "red", CHECK, "--expect", "not fixed"));
    recordRedThenGreenAfterRed(repo);
    const [red = "", green = ""] = fs.readFileSync(ledgerFile(repo), "utf8").trimEnd().split("\n");
    change(repo, `.git/evidence/outputs/${sha256(text)}`, text);
    fs.writeFileSync(ledgerFile(repo), `${red}\n${reseal(green, { testFilesHash: sha256(text) })}\n`);
    assertPasses(review(repo, "reviewer", "approve"));
    const refused = gate(repo);
    assertRefused(refused);
    assert.match(refused.output, /a stored list of test files is malformed/);
  }
});
