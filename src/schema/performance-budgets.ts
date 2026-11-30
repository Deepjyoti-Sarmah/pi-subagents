/**
 * Performance budgets for the supervisor, approved by the owner on 2026-11-30
 * from the unprofiled seed-10 chaos run (docs/evidence/performance/chaos-seed-10.json).
 * This is the only place these limits live; the chaos runner and its tests read them from here.
 */
export const performanceBudgets = {
  /** Supervisor spawn() latency, p99 over the run (measured 19.8 ms). */
  spawnLatencyP99Ms: 100,
  /** Parent event-loop delay, p99 (measured 11.5 ms). */
  parentEventLoopDelayP99Ms: 50,
  /** Peak parent RSS (measured 126 MB). */
  peakRssBytes: 256 * 1024 * 1024,
  /** Mean RSS of runs 101–200 minus mean RSS of runs 1–100 (measured 4.9 MB). */
  rssGrowthBytesFirstToLast100: 32 * 1024 * 1024,
  /** Parent CPU used per run, p99 (measured 207 ms). */
  parentCpuMsPerRunP99: 500,
} as const;

export const budgetNames = [
  "spawnLatencyP99Ms",
  "parentEventLoopDelayP99Ms",
  "peakRssBytes",
  "rssGrowthBytesFirstToLast100",
  "parentCpuMsPerRunP99",
] as const satisfies readonly (keyof typeof performanceBudgets)[];

export type BudgetName = typeof budgetNames[number];

/** Names each budget a measurement exceeds; a measurement that is missing or not a number is itself a violation. */
export function budgetViolations(measured: Readonly<Record<string, unknown>>): string[] {
  const violations: string[] = [];
  for (const name of budgetNames) {
    const value = measured[name];
    const limit = performanceBudgets[name];
    if (typeof value !== "number" || !Number.isFinite(value)) violations.push(`${name}: not measured`);
    else if (value > limit) violations.push(`${name}: ${value} exceeds ${limit}`);
  }
  return violations;
}
