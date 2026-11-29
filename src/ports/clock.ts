export interface CancelableTimer {
  cancel(): void;
}

export interface Clock {
  read(): { monotonicMs: number; bootMs: number };
  schedule(delayMs: number, callback: () => void): CancelableTimer;
}
