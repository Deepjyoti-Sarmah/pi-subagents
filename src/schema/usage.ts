import { Type, type Static } from "typebox";

const strict = { additionalProperties: false };
const NonNegative = Type.Number({ minimum: 0 });

/** Pi AI's Usage shape, kept structural so the supervisor can validate child RPC data. */
export const Usage = Type.Object({
  input: NonNegative,
  output: NonNegative,
  cacheRead: NonNegative,
  cacheWrite: NonNegative,
  cacheWrite1h: Type.Optional(NonNegative),
  reasoning: Type.Optional(NonNegative),
  totalTokens: NonNegative,
  cost: Type.Object({
    input: NonNegative,
    output: NonNegative,
    cacheRead: NonNegative,
    cacheWrite: NonNegative,
    total: NonNegative,
    totalFromProvider: Type.Optional(Type.Boolean()),
  }, strict),
}, strict);
export type Usage = Static<typeof Usage>;

export function addUsage(left: Usage | undefined, right: Usage): Usage {
  if (left === undefined) return structuredClone(right);
  const optionalSum = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
  const cacheWrite1h = optionalSum(left.cacheWrite1h, right.cacheWrite1h);
  const reasoning = optionalSum(left.reasoning, right.reasoning);
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    ...(reasoning === undefined ? {} : { reasoning }),
    totalTokens: left.totalTokens + right.totalTokens,
    cost: {
      input: left.cost.input + right.cost.input,
      output: left.cost.output + right.cost.output,
      cacheRead: left.cost.cacheRead + right.cost.cacheRead,
      cacheWrite: left.cost.cacheWrite + right.cost.cacheWrite,
      total: left.cost.total + right.cost.total,
      totalFromProvider: left.cost.totalFromProvider === true && right.cost.totalFromProvider === true,
    },
  };
}

export function sumUsage(usages: readonly (Usage | undefined)[]): Usage | undefined {
  return usages.reduce<Usage | undefined>((sum, usage) => usage === undefined ? sum : addUsage(sum, usage), undefined);
}
