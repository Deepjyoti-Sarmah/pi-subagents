// no-any: neither a written any nor an any that a library hands out may reach typed code.
import ts from "typescript";
import { findParameter, getElementType, getIteratedType, has, isReference, isWrittenAny, leaks } from "./leaks.ts";
import { isNameOnly, type Report, visitDescendants } from "./project.ts";

/** String(signal.reason) is fine: String declares that it takes any. */
function isGivenToAnyParameter(node: ts.Expression, checker: ts.TypeChecker): boolean {
  const call = node.parent;
  if (!ts.isCallExpression(call) && !ts.isNewExpression(call)) return false;
  const index = call.arguments?.indexOf(node) ?? -1;
  if (call.arguments?.slice(0, Math.max(index, 0)).some(ts.isSpreadElement) === true) return false; // it moves the arguments after it
  const signature = checker.getResolvedSignature(call);
  if (index < 0 || signature === undefined) return false;
  const last = ts.isSpreadElement(node) ? Math.max(index, signature.parameters.length - 1) : index; // a spread may fill every parameter that is left
  for (let at = index; at <= last; at += 1) {
    const declaration = findParameter(signature, at);
    if (declaration === undefined || !isWrittenAny(declaration)) return false;
  }
  return true;
}

/** The parameter (y) => ... takes its type from its context. Each use of it is checked, so its name alone hides nothing. */
function isContextualParameter(node: ts.Expression): boolean {
  return ts.isParameter(node.parent) && node.parent.name === node && node.parent.type === undefined && node.parent.initializer === undefined;
}

function takesAny(node: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isYieldExpression(node) && ts.isExpressionStatement(node.parent)) return true;
  return ts.isTypeOfExpression(node.parent) || isContextualParameter(node) || isGivenToAnyParameter(node, checker);
}

function isMadeOfAny(type: ts.Type, checker: ts.TypeChecker): boolean {
  return isReference(type) && checker.getTypeArguments(type).some((argument) => has(argument, ts.TypeFlags.Any));
}

/** An empty Map holds no any, so it may become a Map of anything. */
function isEmptyAndTyped(node: ts.NewExpression, expected: ts.Type | undefined, checker: ts.TypeChecker): boolean {
  return node.arguments?.length === 0 && expected !== undefined && isReference(expected) && !isMadeOfAny(expected, checker);
}

function checkValue(node: ts.Expression, checker: ts.TypeChecker, report: Report): void {
  const type = checker.getTypeAtLocation(node);
  const expected = checker.getContextualType(node);
  if (expected !== undefined && has(expected, ts.TypeFlags.Unknown)) return;
  const text = node.getText().slice(0, 60);
  if (has(type, ts.TypeFlags.Any)) {
    if (!takesAny(node, checker)) report(node, "no-any", `the value \`${text}\` is any; give it type unknown and parse it`);
  } else if (ts.isNewExpression(node) && isMadeOfAny(type, checker)) {
    if (!isEmptyAndTyped(node, expected, checker)) report(node, "no-any", `\`${text}\` is made of any; write its type arguments`);
  } else if (expected !== undefined && leaks(type, expected, checker, 0)) {
    report(node, "no-any", `an any inside \`${text}\` hides its type`);
  }
}

function getLoopType(type: ts.Type, checker: ts.TypeChecker): ts.Type | undefined {
  return getElementType(type, checker) ?? getIteratedType(type, /^__@asyncIterator@/, checker);
}

/** for (n of list) assigns without an expression that could be checked. */
function checkLoopTarget({ initializer, expression }: ts.ForOfStatement, checker: ts.TypeChecker, report: Report): void {
  const element = ts.isVariableDeclarationList(initializer) ? undefined : getLoopType(checker.getTypeAtLocation(expression), checker);
  if (element !== undefined && leaks(checker.getAwaitedType(element) ?? element, checker.getTypeAtLocation(initializer), checker, 0)) report(initializer, "no-any", `an any is assigned to \`${initializer.getText()}\``);
}

export function checkNoAny(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, "no-any", "any is written here");
    if (ts.isForOfStatement(node)) checkLoopTarget(node, checker, report);
    if (ts.isExpression(node) && !ts.isLiteralExpression(node) && !ts.isPartOfTypeNode(node) && !isNameOnly(node) && node.kind !== ts.SyntaxKind.ImportKeyword) checkValue(node, checker, report);
  });
}
