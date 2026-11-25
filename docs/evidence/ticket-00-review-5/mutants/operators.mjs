// Prints every mutant of a fixed set of operators over the tools, as JSON: [name, file, start, end, replacement].
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
const root = process.argv[2];
const files = fs.globSync("tools/**/*.ts", { cwd: root }).sort();
const out = [];
for (const file of files) {
  const text = fs.readFileSync(path.join(root, file), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const add = (name, node, replacement) => out.push([`op ${name} ${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, file, node.getStart(), node.getEnd(), replacement]);
  const K = ts.SyntaxKind;
  const visit = (node) => {
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if ([K.AmpersandAmpersandToken, K.BarBarToken].includes(op)) {
        add("drop right", node, node.left.getText());
        add("drop left", node, node.right.getText());
      }
    }
    if (ts.isIfStatement(node)) { add("if false", node.expression, "false"); }
    if (ts.isConditionalExpression(node)) { add("cond true", node, node.whenTrue.getText()); add("cond false", node, node.whenFalse.getText()); }
    if (ts.isPropertyAccessExpression(node)) {
      const other = { some: "every", every: "some", findLast: "find", findLastIndex: "findIndex" }[node.name.text];
      if (other !== undefined) add("method", node.name, other);
      if (node.name.text === "filter" && ts.isCallExpression(node.parent) && node.parent.expression === node) add("drop filter", node.parent, node.expression.getText());
    }
    if (ts.isRegularExpressionLiteral(node)) {
      const [, body, flags] = /^\/(.*)\/(\w*)$/s.exec(node.text);
      if (body.startsWith("^")) add("regex start", node, `/${body.slice(1)}/${flags}`);
      if (body.endsWith("$")) add("regex end", node, `/${body.slice(0, -1)}/${flags}`);
      if (flags !== "") add("regex flags", node, `/${body}/`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
// A mutant that does not type-check cannot pass "npm run verify"; it is listed, not run.
const { options } = ts.convertCompilerOptionsFromJson(JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8")).compilerOptions, root);
const texts = new Map();
let version = 0;
const names = ts.parseJsonConfigFileContent(JSON.parse(fs.readFileSync(path.join(root, "tsconfig.json"), "utf8")), ts.sys, root).fileNames.filter((name) => name.includes("/tools/") && !name.includes("/test/"));
const versions = new Map();
const service = ts.createLanguageService({ ...ts.sys, useCaseSensitiveFileNames: () => true, getCompilationSettings: () => ({ ...options, noEmit: true }), getScriptFileNames: () => names, getScriptVersion: (n) => String(versions.get(n) ?? 0), getScriptSnapshot: (n) => { const t = texts.get(n) ?? ts.sys.readFile(n); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); }, getCurrentDirectory: () => root, getDefaultLibFileName: ts.getDefaultLibFilePath });
for (const m of out) {
  const name = path.join(root, m[1]);
  const original = fs.readFileSync(name, "utf8");
  texts.set(name, original.slice(0, m[2]) + m[4] + original.slice(m[3]));
  versions.set(name, ++version);
  m.push(service.getSyntacticDiagnostics(name).length + service.getSemanticDiagnostics(name).length === 0);
  texts.delete(name); versions.set(name, ++version);
}
process.stdout.write(JSON.stringify(out));
