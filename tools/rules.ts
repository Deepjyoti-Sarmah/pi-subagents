// Mechanical checks for the rules marked [checked] in CODE_STYLE.md, TESTING.md and ARCHITECTURE.md.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { Type } from "typebox";
import { Value } from "typebox/value";

type Violation = { file: string; line: number; rule: string; message: string };
type Report = (node: ts.Node, rule: string, message: string) => void;
type Layer = "entry" | "features" | "adapters" | "core" | "ports" | "schema" | "child";

const MAY_IMPORT: Record<Layer, readonly Layer[]> = {
  entry: ["entry", "features", "adapters", "core", "ports", "schema"],
  features: ["features", "core", "ports", "schema"],
  adapters: ["adapters", "core", "ports", "schema"],
  core: ["core", "schema"],
  ports: ["ports", "schema"],
  schema: ["schema"],
  child: ["child", "schema"],
};
const PURE_LAYERS: readonly Layer[] = ["core", "ports", "schema"];
const PI_LAYERS: readonly Layer[] = ["entry", "adapters", "child"];
const IMPURE_GLOBALS = new Set(["Date", "Math.random", "performance", "process", "console", "fetch", "crypto", "setTimeout", "setInterval", "setImmediate", "queueMicrotask"]);
const ENTRY_FILES = ["src/supervisor.ts", "src/extension.ts"];
const TEST_FUNCTIONS = new Set(["test", "it"]);

const Versions = Type.Record(Type.String(), Type.String());
const PackageFile = Type.Object({ dependencies: Type.Optional(Versions), devDependencies: Type.Optional(Versions) });

const librarySources = new Map<string, ts.SourceFile | undefined>();

/** Library files are parsed once per run, however many projects are checked. */
function createCachingHost(options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const parse = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageOptions, ...rest) => {
    if (!name.includes("/node_modules/")) return parse(name, languageOptions, ...rest);
    if (!librarySources.has(name)) librarySources.set(name, parse(name, languageOptions, ...rest));
    return librarySources.get(name);
  };
  return host;
}

function loadProgram(root: string): ts.Program {
  const configPath = path.join(root, "tsconfig.json");
  const config: unknown = ts.parseConfigFileTextToJson(configPath, fs.readFileSync(configPath, "utf8")).config;
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
  return ts.createProgram(parsed.fileNames, parsed.options, createCachingHost(parsed.options));
}

function visitDescendants(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => visitDescendants(child, visit));
}

function isAny(type: ts.Type): boolean {
  return (type.flags & ts.TypeFlags.Any) !== 0;
}

/** True when this expression is the name being declared, or the name after a dot, rather than a value being used. */
function isNameOnly(node: ts.Expression): boolean {
  const parent = node.parent;
  if (!ts.isIdentifier(node)) return false;
  if (ts.isQualifiedName(parent) || ts.isTypeReferenceNode(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent)) return parent.name === node;
  return ts.isBindingElement(parent) && parent.propertyName === node || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
}

function checkNoAny(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, "no-any", "any is written here");
    if (!ts.isExpression(node) || ts.isLiteralExpression(node) || ts.isPartOfTypeNode(node) || isNameOnly(node) || !isAny(checker.getTypeAtLocation(node))) return;
    const expected = checker.getContextualType(node);
    if (expected !== undefined && (expected.flags & ts.TypeFlags.Unknown) !== 0) return;
    report(node, "no-any", `the value \`${node.getText().slice(0, 60)}\` is any; give it type unknown and parse it`);
  });
}

function checkNoEscapeHatches(file: ts.SourceFile, report: Report): void {
  visitDescendants(file, (node) => {
    if (ts.isNonNullExpression(node)) report(node, "no-assertion", "non-null assertion");
    if (ts.isTypeAssertionExpression(node) || (ts.isAsExpression(node) && !ts.isConstTypeReference(node.type))) report(node, "no-assertion", "type assertion");
  });
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, file.text);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    const isComment = token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia;
    if (isComment && /@ts-(ignore|expect-error|nocheck)/.test(scanner.getTokenText())) report(file, "no-suppression", "type checking is suppressed");
  }
}

function checkExhaustiveSwitches(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (!ts.isSwitchStatement(node)) return;
    const type = checker.getTypeAtLocation(node.expression);
    const members = type.isUnion() ? type.types : [type];
    if (!members.every((member) => member.isLiteral() || (member.flags & ts.TypeFlags.BooleanLiteral) !== 0)) return;
    const handled = node.caseBlock.clauses.filter(ts.isCaseClause).map((clause) => checker.typeToString(checker.getTypeAtLocation(clause.expression)));
    const missing = members.map((member) => checker.typeToString(member)).filter((member) => !handled.includes(member));
    if (missing.length > 0) report(node, "exhaustive-switch", `not handled: ${missing.join(", ")}`);
  });
}

function findLayer(relative: string): Layer | null {
  if (ENTRY_FILES.includes(relative)) return "entry";
  const directory = relative.split("/")[1] ?? "";
  switch (directory) {
    case "features": case "adapters": case "core": case "ports": case "schema": case "child": return directory;
    default: return null;
  }
}

function isSiblingModule(layer: Layer, from: string, to: string): boolean {
  return (layer === "features" || layer === "adapters") && from.split("/")[2] !== to.split("/")[2];
}

type Import = { specifier: string; target: string | null; node: ts.Node };

function listImports(file: ts.SourceFile, root: string): Import[] {
  const imports: Import[] = [];
  visitDescendants(file, (node) => {
    const literal = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0]
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    if (literal === undefined || !ts.isStringLiteral(literal)) return;
    const isLocal = literal.text.startsWith(".");
    imports.push({ specifier: literal.text, target: isLocal ? path.relative(root, path.resolve(path.dirname(file.fileName), literal.text)) : null, node });
  });
  return imports;
}

function checkSourceImport(relative: string, layer: Layer, entry: Import, report: Report): void {
  if (entry.target !== null) {
    const target = findLayer(entry.target);
    if (target === null || !MAY_IMPORT[layer].includes(target) || (target === layer && isSiblingModule(layer, relative, entry.target))) report(entry.node, "layers", `${relative} may not import ${entry.target}`);
    return;
  }
  if (entry.specifier === "typebox" || entry.specifier.startsWith("typebox/")) return;
  if (entry.specifier.startsWith("node:")) {
    if (PURE_LAYERS.includes(layer)) report(entry.node, "layers", `${layer} may not use ${entry.specifier}`);
    return;
  }
  if (!entry.specifier.startsWith("@earendil-works/")) report(entry.node, "dependencies", `${entry.specifier} is not provided by pi`);
  else if (!PI_LAYERS.includes(layer)) report(entry.node, "layers", `${layer} may not use pi`);
}

function checkPurity(file: ts.SourceFile, report: Report): void {
  visitDescendants(file, (node) => {
    if (!ts.isIdentifier(node) || isNameOnly(node) || ts.isTypeReferenceNode(node.parent)) return;
    const isMember = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node;
    const name = node.text === "Math" && isMember ? node.parent.getText() : node.text;
    if (IMPURE_GLOBALS.has(name)) report(node, "layers", `core may not use ${name}`);
  });
}

function checkLayers(file: ts.SourceFile, root: string, report: Report): void {
  const relative = path.relative(root, file.fileName);
  const layer = findLayer(relative);
  if (layer === null) return report(file, "layers", `${relative} is not in a known layer`);
  for (const entry of listImports(file, root)) checkSourceImport(relative, layer, entry, report);
  if (layer === "core") checkPurity(file, report);
}

function checkNoCycles(files: ts.SourceFile[], root: string, report: Report): void {
  const byPath = new Map(files.map((file) => [path.relative(root, file.fileName), file]));
  const finished = new Set<string>();
  const visit = (current: string, trail: string[]): void => {
    const file = byPath.get(current);
    if (file === undefined || finished.has(current)) return;
    if (trail.includes(current)) return report(file, "cycle", [...trail.slice(trail.indexOf(current)), current].join(" -> "));
    for (const entry of listImports(file, root)) if (entry.target !== null) visit(entry.target, [...trail, current]);
    finished.add(current);
  };
  for (const name of byPath.keys()) visit(name, []);
}

function isLiteralExpression(node: ts.Expression): boolean {
  return ts.isLiteralExpression(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword;
}

function isAssertCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && /^(assert|expect)/.test(node.expression.getText());
}

function checkAssertCall(call: ts.CallExpression, report: Report): void {
  const [first, second] = call.arguments;
  if (first === undefined) return;
  const isUnary = /^assert(\.ok)?$/.test(call.expression.getText());
  if (isUnary && isLiteralExpression(first)) report(call, "tautology", "asserts a literal");
  if (isUnary || second === undefined) return;
  if (first.getText() === second.getText()) report(call, "tautology", "compares an expression with itself");
  else if (isLiteralExpression(first) && isLiteralExpression(second)) report(call, "tautology", "compares two literals");
}

function checkTestCall(call: ts.CallExpression, report: Report): void {
  const callee = call.expression;
  const base = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : callee.getText();
  if (!TEST_FUNCTIONS.has(base)) return;
  const optionNames = call.arguments.filter(ts.isObjectLiteralExpression).flatMap((options) => options.properties.map((property) => property.name?.getText() ?? ""));
  const modifiers = [...optionNames, ts.isPropertyAccessExpression(callee) ? callee.name.text : ""];
  if (modifiers.some((modifier) => ["skip", "only", "todo"].includes(modifier))) return report(call, "test-skip", "skip, only and todo are not allowed");
  const body = call.arguments.find((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
  let asserts = false;
  if (body !== undefined) visitDescendants(body, (node) => { if (isAssertCall(node)) asserts = true; });
  if (!asserts) report(call, "test-asserts", "this test asserts nothing");
}

function checkTests(file: ts.SourceFile, root: string, report: Report): void {
  for (const entry of listImports(file, root)) {
    if (entry.target === null) continue;
    if (!ENTRY_FILES.includes(entry.target) && !entry.target.startsWith("test/support/")) report(entry.node, "test-seam", `tests may not import ${entry.target}`);
  }
  visitDescendants(file, (node) => {
    if (isAssertCall(node)) checkAssertCall(node, report);
    if (ts.isCallExpression(node)) checkTestCall(node, report);
  });
}

function checkPackageFile(root: string): Violation[] {
  const content: unknown = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const violation = (message: string): Violation => ({ file: "package.json", line: 1, rule: "dependencies", message });
  if (!Value.Check(PackageFile, content)) return [violation("package.json is malformed")];
  const runtime = Object.keys(content.dependencies ?? {}).map((name) => violation(`runtime dependency ${name}`));
  const loose = Object.entries(content.devDependencies ?? {}).filter(([, version]) => !/^\d+\.\d+\.\d+$/.test(version)).map(([name]) => violation(`${name} needs an exact version`));
  return [...runtime, ...loose];
}

function checkProject(root: string): Violation[] {
  const violations = checkPackageFile(root);
  const report: Report = (node, rule, message) => {
    const file = node.getSourceFile();
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    violations.push({ file: path.relative(root, file.fileName), line, rule, message });
  };
  const program = loadProgram(root);
  const checker = program.getTypeChecker();
  const isOurs = (file: ts.SourceFile) => /^(src|test|tools)\//.test(path.relative(root, file.fileName));
  const files = program.getSourceFiles().filter(isOurs);
  for (const file of files) {
    const relative = path.relative(root, file.fileName);
    checkNoAny(file, checker, report);
    checkNoEscapeHatches(file, report);
    checkExhaustiveSwitches(file, checker, report);
    if (relative.startsWith("src/")) checkLayers(file, root, report);
    if (relative.startsWith("test/")) checkTests(file, root, report);
  }
  checkNoCycles(files, root, report);
  return violations;
}

function checkAndPrint(directory: string): void {
  const root = fs.realpathSync(path.resolve(directory));
  const violations = checkProject(root);
  for (const { file, line, rule, message } of violations) console.log(`${path.join(directory, file)}:${line} [${rule}] ${message}`);
  if (violations.length === 0) console.log(`${directory}: rules ok`);
  else process.exitCode = 1;
}

const directories = process.argv.slice(2);
for (const directory of directories.length > 0 ? directories : ["."]) checkAndPrint(directory);
