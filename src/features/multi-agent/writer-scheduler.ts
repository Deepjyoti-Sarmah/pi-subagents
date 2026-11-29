/** Schedules isolated writer work in strict FIFO order. Reservations happen before invoking user work. */
export interface WriterSchedulerOptions {
  capacity: number;
  maxDiskBytes: number;
}

export interface WriterRequest {
  diskBytes: number;
  resources?: readonly string[];
  signal?: AbortSignal;
}

export interface WriterScheduler {
  submit<T>(request: WriterRequest, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface Job {
  bytes: number;
  resources: readonly string[];
  signal: AbortSignal;
  work: () => Promise<void>;
  reject(reason: unknown): void;
  removeAbort(): void;
}

export function createWriterScheduler(options: WriterSchedulerOptions): WriterScheduler {
  if (!Number.isSafeInteger(options.capacity) || options.capacity < 1) throw new Error("writer capacity must be a positive integer");
  if (!Number.isSafeInteger(options.maxDiskBytes) || options.maxDiskBytes < 1) throw new Error("writer disk limit must be a positive integer");

  const queue: Job[] = [];
  const leased = new Set<string>();
  const closeWaiters: (() => void)[] = [];
  let active = 0;
  let activeBytes = 0;
  let closed = false;

  function notifyClosed(): void {
    if (!closed || active !== 0) return;
    for (const resolve of closeWaiters.splice(0)) resolve();
  }

  function pump(): void {
    while (!closed && active < options.capacity && queue.length > 0) {
      const job = queue[0];
      if (!job) return;
      if (activeBytes + job.bytes > options.maxDiskBytes) return;
      if (job.resources.some((resource) => leased.has(resource))) return;
      queue.shift();
      job.removeAbort();
      active += 1;
      activeBytes += job.bytes;
      for (const resource of job.resources) leased.add(resource);
      void job.work().catch(job.reject).finally(() => {
        active -= 1;
        activeBytes -= job.bytes;
        for (const resource of job.resources) leased.delete(resource);
        pump();
        notifyClosed();
      });
    }
  }

  function rejectQueued(job: Job, reason: unknown): void {
    const index = queue.indexOf(job);
    if (index < 0) return;
    queue.splice(index, 1);
    job.removeAbort();
    job.reject(reason);
    pump();
  }

  return {
    submit<T>(request: WriterRequest, work: (signal: AbortSignal) => Promise<T>) {
      if (closed) return Promise.reject(new Error("writer scheduler is closed"));
      if (!Number.isSafeInteger(request.diskBytes) || request.diskBytes < 0) return Promise.reject(new Error("writer disk estimate must be a non-negative integer"));
      if (request.diskBytes > options.maxDiskBytes) return Promise.reject(new Error("writer exceeds the configured disk limit"));
      const resources: string[] = [...new Set<string>(request.resources ?? [])];
      if (resources.length !== (request.resources ?? []).length || resources.some((resource) => resource.trim().length === 0)) {
        return Promise.reject(new Error("writer resources must be unique, non-empty names"));
      }
      const signal = request.signal ?? new AbortController().signal;
      if (signal.aborted) return Promise.reject(signal.reason);

      return new Promise<T>((resolve, reject) => {
        let job: Job;
        const onAbort = () => rejectQueued(job, signal.reason);
        job = {
          bytes: request.diskBytes,
          resources,
          signal,
          work: async () => resolve(await work(signal)),
          reject,
          removeAbort: () => signal.removeEventListener("abort", onAbort),
        };
        queue.push(job);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        else pump();
      });
    },
    close() {
      if (!closed) {
        closed = true;
        for (const job of [...queue]) rejectQueued(job, new Error("writer scheduler is closed"));
      }
      if (active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => closeWaiters.push(resolve));
    },
  };
}
