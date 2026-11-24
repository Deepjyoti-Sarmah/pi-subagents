// no-any: neither a written any nor an any that a library hands out may reach typed code.
import ts from "typescript";
import { isNameOnly, type Report, visitDescendants } from "./project.ts";

const MAX_DEPTH = 3;

function has(type: ts.Type, flags: ts.TypeFlags): boolean {
  return (type.flags & flags) !== 0;
}

function isReference(type: ts.Type): type is ts.TypeReference {
  return "target" in type;
}

/** True when values of the actual type are used as the expected type only because an any inside hides the difference. */
function leaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (actual === expected || depth > MAX_DEPTH || has(expected, ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Void | ts.TypeFlags.TypeParameter)) return false;
  if (has(actual, ts.TypeFlags.Any)) return true;
  if (actual.isUnion()) return actual.types.some((member) => leaks(member, expected, checker, depth));
  if (expected.isUnion()) {
    const matching = expected.types.filter((member) => checker.isTypeAssignableTo(actual, member));
    return matching.length > 0 && matching.every((member) => leaks(actual, member, checker, depth));
  }
  if (!has(actual, ts.TypeFlags.Object) || !has(expected, ts.TypeFlags.Object)) return false;
  if (isReference(actual) && isReference(expected) && actual.target === expected.target) {
    const wanted = checker.getTypeArguments(expected);
    return checker.getTypeArguments(actual).some((argument, index) => {
      const against = wanted[index];
      return against !== undefined && leaks(argument, against, checker, depth + 1);
    });
  }
  return awaitedLeaks(actual, expected, checker, depth) || returnLeaks(actual, expected, checker, depth) || propertyLeaks(actual, expected, checker, depth);
}

/** Promise and PromiseLike are different types with one meaning. */
function awaitedLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const [given, wanted] = [checker.getAwaitedType(actual), checker.getAwaitedType(expected)];
  return given !== undefined && wanted !== undefined && given !== actual && wanted !== expected && leaks(given, wanted, checker, depth + 1);
}

function returnLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const wanted = expected.getCallSignatures()[0];
  const given = actual.getCallSignatures().at(-1);
  if (wanted === undefined || given === undefined) return false;
  return leaks(given.getReturnType(), wanted.getReturnType(), checker, depth + 1);
}

/** Two library types are never compared member by member: their any is the library's business. */
function propertyLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (isLibraryType(actual) && isLibraryType(expected)) return false;
  return expected.getProperties().some((property) => {
    const given = actual.getProperty(property.name);
    return given !== undefined && leaks(checker.getTypeOfSymbol(given), checker.getTypeOfSymbol(property), checker, depth + 1);
  });
}

function isLibraryType(type: ts.Type): boolean {
  const declaration = type.symbol?.declarations?.[0];
  return declaration !== undefined && declaration.getSourceFile().isDeclarationFile;
}

/** String(signal.reason) is fine: String declares that it takes any. */
function isGivenToAnyParameter(node: ts.Expression, checker: ts.TypeChecker): boolean {
  const call = node.parent;
  if (!ts.isCallExpression(call) && !ts.isNewExpression(call)) return false;
  const index = call.arguments?.indexOf(node) ?? -1;
  const parameters = checker.getResolvedSignature(call)?.parameters ?? [];
  const declaration = (parameters[index] ?? parameters.at(-1))?.valueDeclaration;
  if (index < 0 || declaration === undefined || !ts.isParameter(declaration) || declaration.type === undefined) return false;
  if (index >= parameters.length - 1 && declaration.dotDotDotToken !== undefined) return ts.isArrayTypeNode(declaration.type) && declaration.type.elementType.kind === ts.SyntaxKind.AnyKeyword;
  return index < parameters.length && declaration.type.kind === ts.SyntaxKind.AnyKeyword;
}

function checkValue(node: ts.Expression, checker: ts.TypeChecker, report: Report): void {
  const type = checker.getTypeAtLocation(node);
  const expected = checker.getContextualType(node);
  if (expected !== undefined && has(expected, ts.TypeFlags.Unknown)) return;
  const isBareYield = ts.isYieldExpression(node) && ts.isExpressionStatement(node.parent);
  const text = node.getText().slice(0, 60);
  if (has(type, ts.TypeFlags.Any)) {
    if (!isBareYield && !isGivenToAnyParameter(node, checker)) report(node, "no-any", `the value \`${text}\` is any; give it type unknown and parse it`);
  } else if (ts.isNewExpression(node) && isReference(type) && checker.getTypeArguments(type).some((argument) => has(argument, ts.TypeFlags.Any))) {
    report(node, "no-any", `\`${text}\` is made of any; write its type arguments`);
  } else if (expected !== undefined && leaks(type, expected, checker, 0)) {
    report(node, "no-any", `an any inside \`${text}\` hides its type`);
  }
}

export function checkNoAny(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, "no-any", "any is written here");
    if (ts.isExpression(node) && !ts.isLiteralExpression(node) && !ts.isPartOfTypeNode(node) && !isNameOnly(node) && node.kind !== ts.SyntaxKind.ImportKeyword) checkValue(node, checker, report);
  });
}
