// test-skip, test-asserts, tautology and test-seam. Calls are recognised by what they resolve to, never by what they are named.
import path from "node:path";
import ts from "typescript";
import type { ImportsOf } from "./imports.ts";
import { ENTRY_FILES } from "./layers.ts";
import { type Project, type Report, visitDescendants } from "./project.ts";

type TestCall = "test" | "suite" | "skip";
const SKIPS = ["skip", "only", "todo", "runOnly"];

function isFrom(declaration: ts.Node, pattern: RegExp): boolean {
  return pattern.test(declaration.getSourceFile().fileName);
}

function nameOf(declaration: ts.Declaration): string {
  return ts.getNameOfDeclaration(declaration)?.getText() ?? "";
}

function classifyTestFunction(declaration: ts.Declaration | undefined): TestCall | null {
  if (declaration === undefined || !isFrom(declaration, /\/@types\/node\/test\.d\.ts$/)) return null;
  const isContext = ts.isMethodSignature(declaration) && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === "TestContext";
  if (!ts.isFunctionDeclaration(declaration) && !isContext) return null;
  const name = nameOf(declaration);
  if (SKIPS.includes(name)) return "skip";
  return name === "test" || name === "suite" ? name : null;
}

function classifyCall(node: ts.Node, checker: ts.TypeChecker): TestCall | null {
  return ts.isCallExpression(node) ? classifyTestFunction(checker.getResolvedSignature(node)?.declaration) : null;
}

/** The name of the assertion a call makes, such as "equal", or null when it makes none. */
function findAssertion(node: ts.Node, checker: ts.TypeChecker): string | null {
  if (!ts.isCallExpression(node)) return null;
  const declaration = checker.getResolvedSignature(node)?.declaration;
  if (declaration === undefined || ts.isJSDocSignature(declaration)) return null;
  const isSnapshot = isFrom(declaration, /\/@types\/node\/test\.d\.ts$/) && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === "TestContextAssert";
  return isSnapshot || isFrom(declaration, /\/@types\/node\/assert(\/strict)?\.d\.ts$/) ? nameOf(declaration) : null;
}

/** The functions of this project that an expression stands for. */
function findFunctions(node: ts.Node, checker: ts.TypeChecker): ts.Node[] {
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return [node];
  const signatures = ts.isExpression(node) ? checker.getTypeAtLocation(node).getCallSignatures() : [];
  return signatures.flatMap(({ declaration }) => declaration !== undefined && !declaration.getSourceFile().isDeclarationFile ? [declaration] : []);
}

/** True when the node, or any function of this project that it calls or passes on, holds what is wanted. */
function reaches(start: ts.Node, isWanted: (node: ts.Node) => boolean, checker: ts.TypeChecker): boolean {
  const seen = new Set<ts.Node>();
  const queue = [start];
  let found = false;
  for (let next = queue.pop(); next !== undefined && !found; next = queue.pop()) {
    if (seen.has(next)) continue;
    seen.add(next);
    visitDescendants(next, (node) => {
      if (isWanted(node)) found = true;
      if (ts.isCallExpression(node)) queue.push(...[node.expression, ...node.arguments].flatMap((part) => findFunctions(part, checker)));
    });
  }
  return found;
}

function hasSkipOption(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  return call.arguments.map((argument) => checker.getTypeAtLocation(argument))
    .filter((type) => type.getCallSignatures().length === 0 && (type.flags & ts.TypeFlags.Object) !== 0)
    .some((type) => SKIPS.some((name) => type.getProperty(name) !== undefined));
}

function checkTestCall(call: ts.CallExpression, kind: "test" | "suite", checker: ts.TypeChecker, report: Report): void {
  if (hasSkipOption(call, checker)) return report(call, "test-skip", "skip, only and todo are not allowed");
  const bodies = call.arguments.flatMap((argument) => findFunctions(argument, checker));
  const isWanted = (node: ts.Node): boolean => kind === "test" ? findAssertion(node, checker) !== null : classifyCall(node, checker) !== null;
  if (!bodies.some((body) => reaches(body, isWanted, checker))) report(call, "test-asserts", kind === "test" ? "this test asserts nothing" : "this suite has no test");
}

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
}

function isConstant(wrapped: ts.Expression): boolean {
  const node = unwrap(wrapped);
  if (ts.isPrefixUnaryExpression(node)) return isConstant(node.operand);
  if (ts.isTemplateExpression(node)) return node.templateSpans.every((span) => isConstant(span.expression));
  if (ts.isIdentifier(node)) return node.text === "undefined";
  return ts.isLiteralExpression(node) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind);
}

function checkTautology(call: ts.CallExpression, assertion: string, report: Report): void {
  const [first, second] = call.arguments;
  if (first === undefined) return;
  const isUnary = ["assert", "strict", "ok"].includes(assertion);
  if (isUnary && isConstant(first)) report(call, "tautology", "asserts a literal");
  if (isUnary || second === undefined) return;
  if (unwrap(first).getText() === unwrap(second).getText()) report(call, "tautology", "compares an expression with itself");
  else if (isConstant(first) && isConstant(second)) report(call, "tautology", "compares two literals");
}

/** Naming a skip is enough to be refused, so binding or storing one first does not hide it. */
function isSkipReference(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node)) return false;
  return checker.getSymbolAtLocation(node)?.declarations?.some((declaration) => classifyTestFunction(declaration) === "skip") === true;
}

function checkSeams(file: ts.SourceFile, importsOf: ImportsOf, report: Report): void {
  for (const { specifier, target, node } of importsOf(file)) {
    const isSeam = target !== null ? ENTRY_FILES.includes(target) || target.startsWith("test/support/")
      : specifier !== null && /^(node:|typebox$|typebox\/|@earendil-works\/)/.test(specifier);
    if (!isSeam) report(node, "test-seam", `tests may not import ${target ?? specifier ?? "a computed name"}`);
  }
}

export function checkTests(file: ts.SourceFile, { root, checker }: Project, importsOf: ImportsOf, report: Report): void {
  if (!path.relative(root, file.fileName).startsWith("test/")) return;
  checkSeams(file, importsOf, report);
  visitDescendants(file, (node) => {
    if (isSkipReference(node, checker)) report(node, "test-skip", "skip, only and todo are not allowed");
    if (!ts.isCallExpression(node)) return;
    const kind = classifyCall(node, checker);
    if (kind === "skip") report(node, "test-skip", "skip, only and todo are not allowed");
    else if (kind !== null) checkTestCall(node, kind, checker, report);
    const assertion = findAssertion(node, checker);
    if (assertion !== null) checkTautology(node, assertion, report);
  });
}
