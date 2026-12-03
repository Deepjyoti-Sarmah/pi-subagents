// layers and dependencies: the import table of ARCHITECTURE.md.
import path from "node:path";
import ts from "typescript";
import type { Import, ImportsOf } from "./imports.ts";
import { type Project, type Report, visitDescendants } from "./project.ts";
import { checkPurity } from "./purity.ts";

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
export const EXTENSION_FILE = "src/extension.ts";
export const ENTRY_FILES: readonly string[] = ["src/supervisor.ts", "src/viewer.ts", EXTENSION_FILE];

function findLayer(relative: string): Layer | null {
  if (ENTRY_FILES.includes(relative)) return "entry";
  const [top, directory] = relative.split("/");
  if (top !== "src") return null;
  switch (directory) {
    case "features": case "adapters": case "core": case "ports": case "schema": case "child": return directory;
    default: return null;
  }
}

function isSiblingModule(layer: Layer, from: string, to: string): boolean {
  return (layer === "features" || layer === "adapters") && from.split("/")[2] !== to.split("/")[2];
}

function isForbiddenTarget(relative: string, layer: Layer, target: string): boolean {
  const other = findLayer(target);
  return other === null || !MAY_IMPORT[layer].includes(other) || (other === layer && isSiblingModule(layer, relative, target));
}

function checkImport(relative: string, layer: Layer, { specifier, target, isResolved, node }: Import, report: Report): void {
  if (specifier === null) return report(node, "dependencies", "the name of an import may not be computed");
  if (target !== null && isForbiddenTarget(relative, layer, target)) return report(node, "layers", `${relative} may not import ${target}`);
  if (specifier.startsWith("node:") && PURE_LAYERS.includes(layer)) return report(node, "layers", `${layer} may not use ${specifier}`);
  if (specifier.startsWith("@earendil-works/") && layer !== "child" && relative !== EXTENSION_FILE) return report(node, "layers", `${relative} may not use pi`);
  const isProvided = target !== null || specifier === "typebox" || /^(typebox\/|node:|@earendil-works\/)/.test(specifier);
  if (!isProvided) report(node, "dependencies", `${specifier} is not provided by pi`);
  else if (!isResolved) report(node, "dependencies", `${specifier} cannot be found`);
}

/** It loads modules by names that checkImport could not see once its result has another type. */
function checkNoCreateRequire(file: ts.SourceFile, report: Report): void {
  visitDescendants(file, (node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "createRequire") report(node, "dependencies", "source may not use createRequire");
  });
}

export function checkLayers(file: ts.SourceFile, { root, checker }: Project, importsOf: ImportsOf, report: Report): void {
  const relative = path.relative(root, file.fileName);
  const layer = findLayer(relative);
  if (layer === null) return report(file, "layers", `${relative} is not in a known layer`);
  for (const entry of importsOf(file)) checkImport(relative, layer, entry, report);
  checkNoCreateRequire(file, report);
  if (PURE_LAYERS.includes(layer)) checkPurity(file, checker, report);
}
