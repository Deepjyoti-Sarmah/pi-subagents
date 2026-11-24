import type { RunFact, SupervisorFact } from "../schema/run-facts.ts";

export interface Journal {
  /** Resolves once the fact is durable, in the order of the calls. After one failure every append rejects. */
  append(fact: RunFact | SupervisorFact): Promise<void>;
  close(): Promise<void>;
}
