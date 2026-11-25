// Every way one module can load another, and the cycles those loads form.
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import ts from "typescript";
import { type Project, type Report, visitDescendants } from "./project.ts";

/** `specifier` is null when it is computed; `target` is the path from the root when it names a local file. */
export type Import = { specifier: string | null; target: string | null; isResolved: boolean; isTypeOnly: boolean; node: ts.Node };
export type ImportsOf = (file: ts.SourceFile) => Import[];

function findSpecifier(node: ts.Node, checker: ts.TypeChecker): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  if (ts.isImportTypeNode(node)) return ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument;
  if (!ts.isCallExpression(node)) return undefined;
  const isRequire = checker.getTypeAtLocation(node.expression).symbol?.name === "Require";
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || isRequire ? node.arguments[0] : undefined;
}

/** `import { type T }` is not type-only: Node erases the name but still loads the module. */
function isTypeOnly(node: ts.Node): boolean {
  if (ts.isImportTypeNode(node)) return true;
  if (ts.isExportDeclaration(node)) return node.isTypeOnly;
  return ts.isImportDeclaration(node) && node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword;
}

function listImports(file: ts.SourceFile, { root, program, checker }: Project): Import[] {
  const imports: Import[] = [];
  visitDescendants(file, (node) => {
    const literal = findSpecifier(node, checker);
    if (literal === undefined) return;
    const specifier = ts.isStringLiteralLike(literal) ? literal.text : null;
    const isLocal = specifier?.startsWith(".") === true;
    const target = isLocal ? path.resolve(path.dirname(file.fileName), specifier) : null;
    const isResolved = target !== null ? fs.existsSync(target) && fs.statSync(target).isFile()
      : specifier !== null && (specifier.startsWith("node:") ? isBuiltin(specifier) : ts.resolveModuleName(specifier, file.fileName, program.getCompilerOptions(), ts.sys, undefined, undefined, ts.ModuleKind.ESNext).resolvedModule !== undefined);
    imports.push({ specifier, target: target === null ? null : path.relative(root, target), isResolved, isTypeOnly: isTypeOnly(node), node });
  });
  return imports;
}

export function readImports(project: Project): ImportsOf {
  const known = new Map<ts.SourceFile, Import[]>();
  return (file) => {
    const imports = known.get(file) ?? listImports(file, project);
    known.set(file, imports);
    return imports;
  };
}

/** Types are erased before anything runs, so a cycle of types alone is not a cycle. */
export function checkNoCycles({ files, root }: Project, importsOf: ImportsOf, report: Report): void {
  const byPath = new Map(files.map((file) => [path.relative(root, file.fileName), file]));
  const finished = new Set<string>();
  const visit = (current: string, trail: string[]): void => {
    const file = byPath.get(current);
    if (file === undefined || finished.has(current)) return;
    if (trail.includes(current)) return report(file, "cycle", [...trail.slice(trail.indexOf(current)), current].join(" -> "));
    for (const entry of importsOf(file)) if (entry.target !== null && !entry.isTypeOnly) visit(entry.target, [...trail, current]);
    finished.add(current);
  };
  for (const name of byPath.keys()) visit(name, []);
}
