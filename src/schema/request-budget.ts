/** Assistant requests allowed before the supervisor requires a finish call. */
export const finishRequestAt = (budget: number): number => Math.ceil(budget * 1.5);

/** Last assistant request before the supervisor ends the run for exhausting its budget. */
export const hardRequestLimit = (budget: number): number => finishRequestAt(budget) + 3;
