import { readFileSync } from "node:fs";
import type { Clock } from "../../ports/clock.ts";

export const systemClock: Clock = {
  read() {
    const uptime = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1000;
    return { monotonicMs: Number(process.hrtime.bigint()) / 1_000_000, bootMs: uptime };
  },
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return { cancel: () => clearTimeout(timer) };
  },
};
