// Pure layers may use only the globals listed here. Names are resolved, so a local called `process` is not a global.
import ts from "typescript";
import { isNameOnly, type Report, visitDescendants } from "./project.ts";

const PURE_GLOBALS = new Set([
  "Array", "ArrayBuffer", "BigInt", "BigInt64Array", "BigUint64Array", "Boolean", "DataView", "Error", "AggregateError", "Float32Array", "Float64Array",
  "Infinity", "Int16Array", "Int32Array", "Int8Array", "JSON", "Map", "NaN", "Number", "Object", "Promise", "RangeError", "ReferenceError", "RegExp",
  "Set", "String", "Symbol", "SyntaxError", "TextDecoder", "TextEncoder", "TypeError", "URIError", "URL", "URLSearchParams", "Uint16Array", "Uint32Array",
  "Uint8Array", "Uint8ClampedArray", "WeakMap", "WeakSet", "arguments", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "isFinite",
  "isNaN", "parseFloat", "parseInt", "structuredClone", "undefined",
]);

/** A member that makes nothing at run time, so that its computed name is never read. */
function isErased(member: ts.Declaration): boolean {
  return ts.isInterfaceDeclaration(member.parent) || (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Abstract | ts.ModifierFlags.Ambient)) !== 0;
}

function isInType(node: ts.Node): boolean {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isExpressionWithTypeArguments(parent)) return !ts.isHeritageClause(parent.parent) ? false : parent.parent.token === ts.SyntaxKind.ImplementsKeyword || ts.isInterfaceDeclaration(parent.parent.parent);
    if (ts.isTypeNode(parent)) return true;
    if (ts.isComputedPropertyName(parent) && isErased(parent.parent)) return true;
  }
  return false;
}

function isAmbient(declaration: ts.Declaration): boolean {
  return (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Ambient) !== 0;
}

function isFromLibrary(declaration: ts.Declaration): boolean {
  return declaration.getSourceFile().isDeclarationFile;
}

/** A name that this project does not define: a library's global, an ambient declaration, or nothing at all. */
function isGlobal(node: ts.Identifier, checker: ts.TypeChecker): boolean {
  const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) return isImportedAmbient(symbol, checker);
  return (symbol?.declarations ?? []).every((declaration) => isAmbient(declaration) || isFromLibrary(declaration));
}

/** What a library exports is for checkImport to judge; what this project only declares exists in no file. */
function isImportedAmbient(alias: ts.Symbol, checker: ts.TypeChecker): boolean {
  return checker.getAliasedSymbol(alias).declarations?.some((declaration) => isAmbient(declaration) && !isFromLibrary(declaration)) === true;
}

/** A branded type needs `declare const brand: unique symbol`. It makes nothing at run time, and each use of it as a value is still reported. */
function isBrand(node: ts.Identifier): boolean {
  const { parent } = node;
  if (!ts.isVariableDeclaration(parent) || parent.name !== node || parent.type === undefined) return false;
  let { type } = parent;
  while (ts.isParenthesizedTypeNode(type)) type = type.type;
  return ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.UniqueKeyword;
}

/** Math is pure except for Math.random, so it may only be used as `Math.name`. */
function isPureUse(node: ts.Identifier): boolean {
  if (node.text !== "Math") return PURE_GLOBALS.has(node.text);
  return ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && node.parent.name.text !== "random";
}

/** A function's constructor compiles text into code that can reach every global. */
function isConstructorAccess(node: ts.Node, checker: ts.TypeChecker): boolean {
  if (ts.isElementAccessExpression(node)) return mayBeConstructor(node.argumentExpression, checker);
  if (ts.isComputedPropertyName(node)) return mayBeConstructor(node.expression, checker);
  if (!ts.isIdentifier(node) && !ts.isStringLiteralLike(node) || node.text !== "constructor") return false;
  const { parent } = node;
  return ts.isPropertyAccessExpression(parent) || ts.isBindingElement(parent) || ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent);
}

function mayBeConstructor(key: ts.Expression, checker: ts.TypeChecker): boolean {
  const type = checker.getTypeAtLocation(key);
  return (type.isUnion() ? type.types : [type]).some((part) => part.isStringLiteral() && part.value === "constructor");
}

export function checkPurity(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  visitDescendants(file, (node) => {
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) report(node, "layers", "pure code may not use import.meta");
    if (isConstructorAccess(node, checker)) report(node, "layers", "pure code may not reach for a constructor");
    if (ts.isIdentifier(node) && !isNameOnly(node) && !isInType(node) && !isBrand(node) && isGlobal(node, checker) && !isPureUse(node)) report(node, "layers", `pure code may not use ${node.text}`);
  });
}
