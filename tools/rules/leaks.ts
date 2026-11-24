// Whether an any inside one type hides that a value does not fit another.
import ts from "typescript";

const MAX_DEPTH = 3;
const STRUCTURED = ts.TypeFlags.Object | ts.TypeFlags.Intersection;

export function has(type: ts.Type, flags: ts.TypeFlags): boolean {
  return (type.flags & flags) !== 0;
}

export function isReference(type: ts.Type): type is ts.TypeReference {
  return "objectFlags" in type && typeof type.objectFlags === "number" && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

/** True when values of the actual type are used as the expected type only because an any inside hides the difference. */
export function leaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (actual === expected || depth > MAX_DEPTH || has(expected, ts.TypeFlags.Unknown | ts.TypeFlags.Void)) return false;
  if (has(actual, ts.TypeFlags.Any)) return true;
  if (has(actual, ts.TypeFlags.Instantiable)) return constraintLeaks(actual, expected, checker, depth);
  if (actual.isUnion()) return actual.types.some((member) => leaks(member, expected, checker, depth));
  if (expected.isUnion()) {
    const matching = expected.types.filter((member) => checker.isTypeAssignableTo(actual, member));
    return matching.length > 0 && matching.every((member) => leaks(actual, member, checker, depth));
  }
  if (!has(actual, STRUCTURED) && !has(expected, STRUCTURED)) return false;
  if (isReference(actual) && isReference(expected) && actual.target === expected.target) return argumentLeaks(checker.getTypeArguments(actual), checker.getTypeArguments(expected), checker, depth);
  return mappedLeaks(actual, expected, checker, depth) || awaitedLeaks(actual, expected, checker, depth) || elementLeaks(actual, expected, checker, depth) || signatureLeaks(actual, expected, checker, depth) || indexLeaks(actual, expected, checker, depth) || propertyLeaks(actual, expected, checker, depth);
}

/** A type parameter, or another type that depends on one, is used as what it is limited to. */
function constraintLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const constraint = checker.getBaseConstraintOfType(actual);
  return constraint !== undefined && constraint !== actual && leaks(constraint, expected, checker, depth);
}

function getTemplateType(type: ts.Type, checker: ts.TypeChecker): ts.Type | undefined {
  const declaration = type.symbol?.declarations?.[0];
  return declaration !== undefined && ts.isMappedTypeNode(declaration) && declaration.type !== undefined ? checker.getTypeFromTypeNode(declaration.type) : undefined;
}

/** A mapped type over a type parameter's keys has no properties to compare, so what it is made of is compared. */
function mappedLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  if (actual.getProperties().length > 0) return false;
  if (actual.aliasSymbol !== undefined && actual.aliasSymbol === expected.aliasSymbol) return argumentLeaks(actual.aliasTypeArguments ?? [], expected.aliasTypeArguments ?? [], checker, depth);
  const [given, wanted] = [getTemplateType(actual, checker), getTemplateType(expected, checker)];
  return given !== undefined && wanted !== undefined && leaks(given, wanted, checker, depth + 1);
}

function argumentLeaks(given: readonly ts.Type[], wanted: readonly ts.Type[], checker: ts.TypeChecker, depth: number): boolean {
  return given.some((argument, index) => {
    const against = wanted[index];
    return against !== undefined && leaks(argument, against, checker, depth + 1);
  });
}

/** An own name is escaped, so only a symbol's begins like this, even beside a property literally named "__@x". */
function isSymbolNamed({ escapedName }: ts.Symbol): boolean {
  return String(escapedName).startsWith("__@");
}

/** What a loop over this type gives. */
export function getElementType(type: ts.Type, checker: ts.TypeChecker): ts.Type | undefined {
  return getIteratedType(type, /^__@iterator@/, checker);
}

/** The element type that an iterator method names. */
export function getIteratedType(type: ts.Type, methods: RegExp, checker: ts.TypeChecker): ts.Type | undefined {
  const method = type.getProperties().find(({ escapedName }) => methods.test(String(escapedName)));
  const iterator = method && checker.getTypeOfSymbol(method).getCallSignatures()[0]?.getReturnType();
  return iterator !== undefined && isReference(iterator) ? checker.getTypeArguments(iterator)[0] : undefined;
}

/** What next() yields. A generator and an iterator are different types that yield the same. */
function getYieldType(type: ts.Type, checker: ts.TypeChecker): ts.Type | undefined {
  const next = type.getProperties().find(({ escapedName }) => escapedName === "next");
  const returned = next && checker.getTypeOfSymbol(next).getCallSignatures()[0]?.getReturnType();
  const result = returned && checker.getAwaitedType(returned);
  const yielded = result?.isUnion() === true ? result.types.find(({ symbol }) => symbol?.name === "IteratorYieldResult") : undefined;
  return yielded !== undefined && isReference(yielded) ? checker.getTypeArguments(yielded)[0] : undefined;
}

/** An array, a read-only array and an Iterable are different types that hold the same elements. */
function elementLeaks(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker, depth: number): boolean {
  const streamed = isLibraryPair(actual, expected, checker) && !isGeneric(actual, checker) ? [] : [(type: ts.Type) => getIteratedType(type, /^__@asyncIterator@/, checker), getYieldType];
  const ways = [getElementType, ...streamed];
  return ways.some((getType) => {
    const [given, wanted] = [getType(actual, checker), getType(expected, checker)];
    return given !== undefined && wanted !== undefined && leaks(given, wanted, checker, depth + 1);
  });
}

/** getProperty() escapes the name it is given, so it finds no property that a symbol names. */
function findSameProperty(type: ts.Type, { escapedName }: ts.Symbol): ts.Symbol | undefined {
  return type.getProperties().find((property) => property.escapedName === escapedName);
}

/** The type of a property's key, as an index signature would describe it. */
function getKeyType(property: ts.Symbol, checker: ts.TypeChecker): ts.Type {
  return isSymbolNamed(property) ? checker.getESSymbolType() : checker.getStringLiteralType(property.name);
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
    return findSameProperty(actual, property) === undefined && given.some((from) => covers(from, key, checker) && leaks(from.type, checker.getTypeOfSymbol(property), checker, depth + 1));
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

export function isWrittenAny({ dotDotDotToken, type }: ts.ParameterDeclaration): boolean {
  const written = dotDotDotToken !== undefined && type !== undefined && ts.isArrayTypeNode(type) ? type.elementType : type;
  return written?.kind === ts.SyntaxKind.AnyKeyword;
}

export function findParameter(signature: ts.Signature, index: number): ts.ParameterDeclaration | undefined {
  const declaration = (signature.parameters[index] ?? signature.parameters.at(-1))?.valueDeclaration;
  return declaration !== undefined && ts.isParameter(declaration) ? declaration : undefined;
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
  if (isLibraryPair(actual, expected, checker)) return false;
  return expected.getProperties().some((property) => {
    const given = findSameProperty(actual, property);
    return given !== undefined && leaks(checker.getTypeOfSymbol(given), checker.getTypeOfSymbol(property), checker, depth + 1);
  });
}

function isLibraryPair(actual: ts.Type, expected: ts.Type, checker: ts.TypeChecker): boolean {
  return isLibraryType(actual, checker) && isLibraryType(expected, checker);
}

/** The arguments of a type are its user's: a Readable's any is the library's, an AsyncGenerator's is not. */
function isGeneric(type: ts.Type, checker: ts.TypeChecker): boolean {
  return isReference(type) && checker.getTypeArguments(type).length > 0;
}

function isLibraryType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (checker.isTupleType(type)) return true;
  const declaration = type.symbol?.declarations?.[0];
  return declaration !== undefined && !ts.isMappedTypeNode(declaration) && declaration.getSourceFile().isDeclarationFile;
}
