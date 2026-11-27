/** Bounded state for finished-tool repetition and alternating-cycle detection. */
export interface LoopHistory {
  repeats: readonly string[];
  cycle: readonly string[];
}

export interface LoopDecision {
  history: LoopHistory;
  progress: boolean;
  warning: 3 | 5 | null;
  stop: "repeat" | "cycle" | null;
}

export const emptyLoopHistory: LoopHistory = { repeats: [], cycle: [] };

export function observeTool(history: LoopHistory, key: string, resetCycle: boolean): LoopDecision {
  const repeatCount = history.repeats.filter((item) => item === key).length + 1;
  const repeats = [...history.repeats, key].slice(-64);
  const cycle = [...(resetCycle ? [] : history.cycle), key].slice(-4);
  const alternating = cycle.length === 4 && cycle[0] === cycle[2] && cycle[1] === cycle[3] && cycle[0] !== cycle[1];
  return {
    history: { repeats, cycle },
    progress: !history.repeats.includes(key),
    warning: repeatCount === 3 || repeatCount === 5 ? repeatCount : null,
    stop: repeatCount >= 8 ? "repeat" : alternating ? "cycle" : null,
  };
}
