import { setTimeout as delay } from "node:timers/promises";

/** Polls until the condition holds; throws at the deadline. */
export async function waitUntil(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`not met within ${timeoutMs} ms`);
    await delay(20);
  }
}
