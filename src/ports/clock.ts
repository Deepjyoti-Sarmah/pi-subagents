export interface CancelableTimer {
  cancel(): void;
}

export interface Clock {
  schedule(delayMs: number, callback: () => void): CancelableTimer;
}
