import { Type, type Static } from "typebox";

/** The arguments of `finish`: what the child says. Never evidence. */
export const Claim = Type.Object(
  {
    status: Type.Enum(["done", "blocked"], { type: "string" }),
    summary: Type.String({ minLength: 1, pattern: "\\S", description: "what was done, or the exact blocker; not empty" }),
    evidence: Type.String({ description: "checks you ran and their outcome" }),
  },
  { additionalProperties: false },
);
export type Claim = Static<typeof Claim>;
