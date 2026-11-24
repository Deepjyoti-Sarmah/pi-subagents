// no-any: neither a written any nor an any that a library hands out may reach typed code.
import ts from "typescript";
import { isNameOnly, type Report, visitDescendants } from "./project.ts";

const MAX_DEPTH = 3;
const STRUCTURED = ts.TypeFlags.Object | ts.TypeFlags.Intersection;

function has(type: ts.Type, flags: ts.TypeFlags): boolean {
  return (type.flags & flags) !== 0;
}

function isReference(type: ts.Type): type is ts.TypeReference {
  return "objectFlags" in type && typeof type.objectFlags === "number" && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

/** True when values of the actual type are used as the expected type only because an any inside hides the difference. */
function leaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (actual === expected || depth > MAX_DEPTH || has(expected, ts.TypeFlags.Unknown | ts.TypeFlags.Void)) return false;
  if (has(actual, ts.TypeFlags.Any)) return true;
  if (actual.isUnion()) return actual.types.some((member) => leaks(member, expected, checker, depth));
  if (expected.isUnion()) {
    const matching = expected.types.filter((member) => checker.isTypeAssignableTo(actual, member));
    return matching.length > 0 && matching.every((member) => leaks(actual, member, checker, depth));
  }
  if (!has(actual, STRUCTURED) || !has(expected, STRUCTURED)) return false;
  if (isReference(actual) && isReference(expected) && actual.target === expected.target) {
    const wanted = checker.getTypeArguments(expected);
    return checker.getTypeArguments(actual).some((argument, index) => {
      const against = wanted[index];
      return against !== undefined && leaks(argument, against, checker, depth + 1);
    });
  }
  return awaitedLeaks(actual, expected, checker, depth) || elementLeaks(actual, expected, checker, depth) || signatureLeaks(actual, expected, checker, depth) || indexLeaks(actual, expected, checker, depth) || propertyLeaks(actual, expected, checker, depth);
}

/** What a loop over this type, or a number index into it, gives. */
function getElementType(type: ts.Type, checker: ts.TypeChecker, methods = /^__@iterator@/): ts.Type | undefined {
  const indexed = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
  if (indexed !== undefined) return indexed;
  const method = type.getProperties().find(({ name }) => methods.test(name));
  const iterator = method && checker.getTypeOfSymbol(method).getCallSignatures()[0]?.getReturnType();
  return iterator !== undefined && isReference(iterator) ? checker.getTypeArguments(iterator)[0] : undefined;
}

/** An array, a read-only array and an Iterable are different types that hold the same elements. */
function elementLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const [given, wanted] = [getElementType(actual, checker), getElementType(expected, checker)];
  return given !== undefined && wanted !== undefined && leaks(given, wanted, checker, depth + 1);
}

/** The type of a property's key, as an index signature would describe it. */
function getKeyType({ name }: ts.Symbol, checker: ts.TypeChecker): ts.Type {
  return name.startsWith("__@") ? checker.getESSymbolType() : checker.getStringLiteralType(name);
}

function covers(index: ts.IndexInfo, key: ts.Type, checker: ts.TypeChecker): boolean {
  if (checker.isTypeAssignableTo(key, index.keyType)) return true;
  if (has(index.keyType, ts.TypeFlags.String) && has(key, ts.TypeFlags.Number)) return true;
  return has(index.keyType, ts.TypeFlags.Number) && key.isStringLiteral() && String(Number(key.value)) === key.value;
}

/** The properties and indexes of one type that an index of the other may read, and the other way round for an optional property. */
function indexLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const [given, wanted] = [checker.getIndexInfosOfType(actual), checker.getIndexInfosOfType(expected)];
  const fromIndex = given.some((from) => wanted.some((to) => (covers(to, from.keyType, checker) || covers(from, to.keyType, checker)) && leaks(from.type, to.type, checker, depth + 1)));
  const fromProperty = wanted.length > 0 && actual.getProperties().some((property) => {
    const key = getKeyType(property, checker);
    return wanted.some((to) => covers(to, key, checker) && leaks(checker.getTypeOfSymbol(property), to.type, checker, depth + 1));
  });
  return fromIndex || fromProperty || given.length > 0 && expected.getProperties().some((property) => {
    const key = getKeyType(property, checker);
    return actual.getProperty(property.name) === undefined && given.some((from) => covers(from, key, checker) && leaks(from.type, checker.getTypeOfSymbol(property), checker, depth + 1));
  });
}

/** Promise and PromiseLike are different types with one meaning. */
function awaitedLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const [given, wanted] = [checker.getAwaitedType(actual), checker.getAwaitedType(expected)];
  return given !== undefined && wanted !== undefined && given !== actual && wanted !== expected && leaks(given, wanted, checker, depth + 1);
}

/** The last overload given stands for all of them, as it does in TypeScript's own inference. */
function signatureLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const given = actual.getCallSignatures().at(-1);
  if (given === undefined) return false;
  return expected.getCallSignatures().some((wanted) => leaks(given.getReturnType(), wanted.getReturnType(), checker, depth + 1) || parameterLeaks(given, wanted, checker, depth));
}

function isWrittenAny({ dotDotDotToken, type }: ts.ParameterDeclaration): boolean {
  const written = dotDotDotToken !== undefined && type !== undefined && ts.isArrayTypeNode(type) ? type.elementType : type;
  return written?.kind === ts.SyntaxKind.AnyKeyword;
}

function findParameter(signature: ts.Signature, index: number): ts.ParameterDeclaration | undefined {
  const declaration = (signature.parameters[index] ?? signature.parameters.at(-1))?.valueDeclaration;
  if (declaration === undefined || !ts.isParameter(declaration)) return undefined;
  return index < signature.parameters.length || declaration.dotDotDotToken !== undefined ? declaration : undefined;
}

function getParameterType(signature: ts.Signature, index: number, checker: ts.TypeChecker): ts.Type | undefined {
  const { parameters } = signature;
  const last = parameters.length - 1;
  const rest = parameters[last];
  if (rest === undefined || index < last || findParameter(signature, last)?.dotDotDotToken === undefined) return parameters[index] && checker.getTypeOfSymbol(parameters[index]);
  const type = checker.getTypeOfSymbol(rest);
  const items = isReference(type) ? checker.getTypeArguments(type) : [];
  return checker.isTupleType(type) ? items[index - last] : items[0];
}

/** Arguments flow from the caller to the callback. One that a library writes as any, as for a listener, is the library's business. */
function parameterLeaks(given: ts.Signature, wanted: ts.Signature, checker: ts.TypeChecker, depth: number): boolean {
  return Array.from({ length: Math.max(given.parameters.length, wanted.parameters.length) }).some((_, index) => {
    const declaration = findParameter(wanted, index);
    const [from, to] = [getParameterType(wanted, index, checker), getParameterType(given, index, checker)];
    if (from === undefined || to === undefined || (declaration !== undefined && isWrittenAny(declaration))) return false;
    // A parameter of the callback's own type accepts anything.
    if (given.getTypeParameters()?.some((own) => own === to && own.getConstraint() === undefined) === true) return false;
    return leaks(from, to, checker, depth + 1);
  });
}

/** Two library types are never compared member by member: their any is the library's business. */
function propertyLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (isLibraryType(actual, checker) && isLibraryType(expected, checker)) return false;
  return expected.getProperties().some((property) => {
    const given = actual.getProperty(property.name);
    return given !== undefined && leaks(checker.getTypeOfSymbol(given), checker.getTypeOfSymbol(property), checker, depth + 1);
  });
}

function isLibraryType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (checker.isTupleType(type)) return true;
  const declaration = type.symbol?.declarations?.[0];
  return declaration !== undefined && !ts.isMappedTypeNode(declaration) && declaration.getSourceFile().isDeclarationFile;
}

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

/** for (n of list) assigns without an expression that could be checked. */
function checkLoopTarget({ initializer, expression }: ts.ForOfStatement, checker: ts.TypeChecker, report: Report): void {
  const element = ts.isVariableDeclarationList(initializer) ? undefined : getElementType(checker.getTypeAtLocation(expression), checker, /^__@(iterator|asyncIterator)@/);
  if (element !== undefined && leaks(checker.getAwaitedType(element) ?? element, checker.getTypeAtLocation(initializer), checker, 0)) report(initializer, "no-any", `an any is assigned to \`${initializer.getText()}\``);
}

export function checkNoAny(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (node.kind === ts.SyntaxKind.AnyKeyword) report(node, "no-any", "any is written here");
    if (ts.isForOfStatement(node)) checkLoopTarget(node, checker, report);
    if (ts.isExpression(node) && !ts.isLiteralExpression(node) && !ts.isPartOfTypeNode(node) && !isNameOnly(node) && node.kind !== ts.SyntaxKind.ImportKeyword) checkValue(node, checker, report);
  });
}
