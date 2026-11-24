// One project to check: its program, its own files, and how a broken rule is reported.
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { Refusal } from "../ledger/refusal.ts";

export type Violation = { file: string; line: number; rule: string; message: string };
export type Report = (node: ts.Node, rule: string, message: string) => void;
export type Project = { root: string; program: ts.Program; checker: ts.TypeChecker; files: ts.SourceFile[] };

const librarySources = new Map<string, ts.SourceFile | undefined>();

/** Library files are parsed once per run, however many projects are checked. */
function createHost(options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const parse = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageOptions, ...rest) => {
    if (!name.includes("/node_modules/")) return parse(name, languageOptions, ...rest);
    if (!librarySources.has(name)) librarySources.set(name, parse(name, languageOptions, ...rest));
    return librarySources.get(name);
  };
  return host;
}

/** Reads a file that every project has. */
export function readProjectFile(root: string, name: string): string {
  if (!fs.existsSync(path.join(root, name))) throw new Refusal(`${name} is missing`);
  return fs.readFileSync(path.join(root, name), "utf8");
}

export function loadProject(root: string): Project {
  const configPath = path.join(root, "tsconfig.json");
  const { config, error }: { config?: unknown; error?: ts.Diagnostic } = ts.parseConfigFileTextToJson(configPath, readProjectFile(root, "tsconfig.json"));
  if (error !== undefined) throw new Refusal("tsconfig.json is malformed");
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath);
  const program = ts.createProgram(parsed.fileNames, parsed.options, createHost(parsed.options));
  const isOurs = (file: ts.SourceFile) => /^(src|test|tools)\//.test(path.relative(root, file.fileName)) && !file.isDeclarationFile;
  return { root, program, checker: program.getTypeChecker(), files: program.getSourceFiles().filter(isOurs) };
}

export function visitDescendants(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => visitDescendants(child, visit));
}

/** True when this identifier names something rather than being a value that is used. */
export function isNameOnly(node: ts.Node): boolean {
  const parent = node.parent;
  if (ts.isPrivateIdentifier(node)) return true; // TypeScript has no type for the name itself
  if (!ts.isIdentifier(node)) return false;
  if (ts.isQualifiedName(parent) || ts.isTypeReferenceNode(parent) || ts.isMetaProperty(parent)) return true;
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent)) return parent.name === node;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return true;
  return ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
}
