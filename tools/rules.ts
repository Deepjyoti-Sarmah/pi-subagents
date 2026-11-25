// Mechanical checks for the rules marked [checked] in CODE_STYLE.md, TESTING.md and ARCHITECTURE.md.
import fs from "node:fs";
import path from "node:path";
import { Refusal } from "./ledger/refusal.ts";
import { checkNoAny } from "./rules/any.ts";
import { checkEveryFileIsChecked, checkPackageFile } from "./rules/files.ts";
import { checkNoCycles, readImports } from "./rules/imports.ts";
import { checkLayers } from "./rules/layers.ts";
import { loadProject, type Report, type Violation } from "./rules/project.ts";
import { checkTests } from "./rules/tests.ts";
import { checkExhaustiveSwitches, checkNoAssertions, checkNoSuppressions } from "./rules/types.ts";

function checkProject(root: string): Violation[] {
  const project = loadProject(root);
  const violations = [...checkPackageFile(root), ...checkEveryFileIsChecked(project)];
  const report: Report = (node, rule, message) => {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    violations.push({ file: path.relative(root, file.fileName), line, rule, message });
  };
  const importsOf = readImports(project);
  for (const file of project.files) {
    checkNoAny(file, project.checker, report);
    checkNoAssertions(file, report);
    checkNoSuppressions(file, report);
    checkExhaustiveSwitches(file, project.checker, report);
    if (path.relative(root, file.fileName).startsWith("src/")) checkLayers(file, project, importsOf, report);
    checkTests(file, project, importsOf, report);
  }
  checkNoCycles(project, importsOf, report);
  return violations;
}

function checkAndPrint(directory: string): void {
  if (!fs.existsSync(directory)) throw new Refusal("no such directory");
  const root = fs.realpathSync(path.resolve(directory));
  const violations = checkProject(root);
  for (const { file, line, rule, message } of violations) console.log(`${path.join(directory, file)}:${line} [${rule}] ${message}`);
  if (violations.length === 0) console.log(`${directory}: rules ok`);
  else process.exitCode = 1;
}

const directories = process.argv.slice(2);
for (const directory of directories.length > 0 ? directories : [path.dirname(import.meta.dirname)]) {
  try {
    checkAndPrint(directory);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`refused: ${directory}: ${error.message}`);
    process.exitCode = 1;
  }
}
