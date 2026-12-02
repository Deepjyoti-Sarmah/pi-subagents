import { Type, type Static } from "typebox";

const count = Type.Number({ minimum: 0 });

export const RunCounters = Type.Object({
  requests: count,
  inputTokens: count,
  outputTokens: count,
  totalTokens: count,
  cost: count,
  retries: count,
  reminders: count,
  challenges: count,
  repairs: count,
  denials: count,
  deadlineFires: count,
  checkTimeMs: count,
}, { additionalProperties: false });
export type RunCounters = Static<typeof RunCounters>;
