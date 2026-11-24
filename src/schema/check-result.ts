import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
/** Identity of the frozen copy the check judged. */
const tree = Type.String();
/** Tail of stdout and stderr, in arrival order. */
const output = Type.String();

export const CheckResult = Type.Union([
  Type.Object({ outcome: Type.Literal("passed"), exitCode: Type.Literal(0), tree, output }, strict),
  Type.Object({ outcome: Type.Literal("failed"), exitCode: Type.Integer(), tree, output }, strict),
  /** The check could not complete, which says nothing about the work. */
  Type.Object(
    {
      outcome: Type.Literal("unavailable"),
      exitCode: Type.Null(),
      tree: Type.Union([tree, Type.Null()]),
      output,
      reason: Type.String(),
    },
    strict,
  ),
]);
export type CheckResult = Static<typeof CheckResult>;
