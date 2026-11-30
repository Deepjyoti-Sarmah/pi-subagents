export interface RunCounters {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
  retries: number;
  reminders: number;
  challenges: number;
  repairs: number;
  denials: number;
  deadlineFires: number;
  checkTimeMs: number;
}
