// no-assertion, no-suppression and exhaustive-switch: the other ways to silence the type checker.
import ts from "typescript";
import { type Report, visitDescendants } from "./project.ts";

export function checkNoAssertions(file: ts.SourceFile, report: Report): void {
  visitDescendants(file, (node) => {
    if (ts.isNonNullExpression(node)) report(node, "no-assertion", "non-null assertion");
    if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.exclamationToken !== undefined) report(node, "no-assertion", "definite assignment assertion");
    if (ts.isTypeAssertionExpression(node) || (ts.isAsExpression(node) && !ts.isConstTypeReference(node.type))) report(node, "no-assertion", "type assertion");
  });
}

/** Comments sit between parsed tokens, so text inside strings, templates and regexes is never taken for one. */
function listComments(file: ts.SourceFile): ts.CommentRange[] {
  const comments = new Map<number, ts.CommentRange>();
  const visit = (node: ts.Node): void => {
    const children = node.getChildren(file).filter(({ kind }) => kind < ts.SyntaxKind.FirstJSDocNode || kind > ts.SyntaxKind.LastJSDocNode);
    if (children.length > 0) return children.forEach(visit);
    const ranges = [...(ts.getLeadingCommentRanges(file.text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(file.text, node.end) ?? [])];
    for (const range of ranges) comments.set(range.pos, range);
  };
  visit(file);
  return [...comments.values()];
}

/** Covers more than TypeScript's own scanner, which honours a directive with anything after it, never less. Prose that mentions one is fine. */
export function checkNoSuppressions(file: ts.SourceFile, report: Report): void {
  for (const { pos, end } of listComments(file)) {
    const lines = file.text.slice(pos, end).split(/[\n\r\u2028\u2029]/);
    if (lines.some((line) => /^[\s/*]*@ts-(ignore|expect-error|nocheck)/i.test(line))) report(file, "no-suppression", `type checking is suppressed on line ${file.getLineAndCharacterOfPosition(pos).line + 1}`);
  }
}

/** A default does not excuse a missing member, unless the type has open members such as string. */
export function checkExhaustiveSwitches(file: ts.SourceFile, checker: ts.TypeChecker, report: Report): void {
  const print = (type: ts.Type): string => checker.typeToString(type);
  visitDescendants(file, (node) => {
    if (!ts.isSwitchStatement(node) || node.expression.kind === ts.SyntaxKind.TrueKeyword) return;
    const declared = checker.getTypeAtLocation(node.expression);
    const type = checker.getBaseConstraintOfType(declared) ?? declared;
    const members = type.isUnion() ? type.types : [type];
    if (!members.every((member) => (member.flags & ts.TypeFlags.Unit) !== 0)) return;
    const handled = node.caseBlock.clauses.filter(ts.isCaseClause).map((clause) => print(checker.getTypeAtLocation(clause.expression)));
    const missing = members.map(print).filter((member) => !handled.includes(member));
    if (missing.length > 0) report(node, "exhaustive-switch", `not handled: ${missing.join(", ")}`);
  });
}
