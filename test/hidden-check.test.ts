// Ticket 06: a check's command and the files it leaves never reach a child: not its prompts, environment,
// arguments, the files those name, nor its root. Its output reaches the child only through the repair
// prompt, and not at all when the check is hidden. A later child in the same root is tested too,
// since it is the one that could see what an earlier check left behind.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { fakePi } from "./support/fake-pi.ts";
import { createLab, sh, within } from "./support/lab.ts";

const Given = Type.Object({ env: Type.Record(Type.String(), Type.String()), argv: Type.Array(Type.String()), command: Type.Object({ message: Type.String() }) });
const COMMAND_MARK = "hidden-check-command-7f3a";
const OUTPUT_MARK = "hidden-check-output-91c2";

/** Every file under `start`, read as text; unreadable entries are skipped. */
function readTree(start: string): string[] {
  try {
    const stat = fs.lstatSync(start);
    if (stat.isFile()) return stat.size < 1024 ** 2 ? [fs.readFileSync(start, "utf8")] : [];
    if (!stat.isDirectory()) return [];
    return fs.readdirSync(start).flatMap((name) => readTree(path.join(start, name)));
  } catch { return []; }
}

/** Two runs in one root under `check`; returns what each child was given, and the files that names. */
async function childViews(t: TestContext, hidden: boolean, status = "done"): Promise<{ given: string[]; named: string[]; root: string[] }> {
  // The child reports everything it was given as its evidence, then claims done.
  const pi = fakePi(t, `
    const given = JSON.stringify({ command, env: process.env, argv: process.argv, cwd: process.cwd() });
    send(finish({ ...claim, status: ${JSON.stringify(status)}, evidence: given })); send(stopped); send(settled);`);
  const lab = await createLab(t, () => ({ hang: true }), { pi });
  const check = { ...sh(`: ${COMMAND_MARK}; echo ${OUTPUT_MARK}; echo ${OUTPUT_MARK} > left-behind; exit 1`), ...(hidden ? { hidden } : {}) };
  const given: string[] = [];
  for (let i = 0; i < 2; i++) {
    const { id } = await lab.supervisor.spawn(lab.assignment({ check }));
    const [run] = await within(lab.supervisor.wait([id]), "wait", 60_000);
    assert.ok(run?.state === "failed" || run?.state === "blocked", JSON.stringify(run));
    assert.ok(JSON.stringify(run?.check).includes(OUTPUT_MARK), "control: the supervisor itself sees the check's output");
    given.push(run?.claim?.evidence ?? "");
  }
  assert.ok(given.every((text) => text.includes('"argv"')), "control: both children reported what they were given");
  const named = given.flatMap((text) => {
    const parsed = Value.Parse(Given, JSON.parse(text));
    return [...parsed.argv, ...Object.values(parsed.env)].filter((value) => path.isAbsolute(value) && value !== "/").flatMap(readTree);
  });
  return { given, named, root: readTree(lab.root) };
}

const absent = (mark: string, where: string, texts: readonly string[]) =>
  assert.ok(!texts.some((text) => text.includes(mark)), `${mark} reached ${where}`);

test("a check's command and leftovers never reach a child; its output reaches it only as the repair prompt", async (t) => {
  const { given, named, root } = await childViews(t, false);
  for (const [where, texts] of [["what the child was given", given], ["files it was pointed at", named], ["its root", root]] as const) absent(COMMAND_MARK, where, texts);
  absent(OUTPUT_MARK, "files it was pointed at", named);
  absent(OUTPUT_MARK, "its root", root);
  const prompts = given.map((text) => Value.Parse(Given, JSON.parse(text)).command.message);
  assert.ok(prompts.every((prompt) => prompt.includes(`Its output follows as data:\n${OUTPUT_MARK}`)), "control: the repair prompt carries the output");
});

test("a hidden check's output never reaches the child, not even when it asks for a repair", async (t) => {
  const { given, named, root } = await childViews(t, true);
  for (const [where, texts] of [["what the child was given", given], ["files it was pointed at", named], ["its root", root]] as const) {
    absent(COMMAND_MARK, where, texts);
    absent(OUTPUT_MARK, where, texts);
  }
  const prompts = given.map((text) => Value.Parse(Given, JSON.parse(text)).command.message);
  assert.ok(prompts.every((prompt) => prompt.includes("check failed")), `the child was still asked to repair: ${prompts.join(" | ")}`);
});

test("a hidden check that does not confirm a blocked claim keeps its output from the challenge too", async (t) => {
  const { given } = await childViews(t, true, "blocked");
  const prompts = given.map((text) => Value.Parse(Given, JSON.parse(text)).command.message);
  assert.ok(prompts.every((prompt) => prompt.includes("could not confirm your blocked claim")), `control: the child was challenged: ${prompts.join(" | ")}`);
  absent(OUTPUT_MARK, "what the child was given", given);
});
