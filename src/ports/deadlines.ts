import type { ChildActivity } from "./child-process.ts";

export interface RunDeadlines {
  activity(kind: ChildActivity): void;
  stop(): void;
}
