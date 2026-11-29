import type { RunFact, SupervisorFact } from "../schema/run-facts.ts";

export interface Journal {
  /** Complete, validated facts from every prior segment. */
  records: readonly Record<string, unknown>[];
  /** Resolves once the fact is durable, in the order of the calls. After one failure every append rejects. */
  append(fact: RunFact | SupervisorFact): Promise<void>;
  close(): Promise<void>;
}
