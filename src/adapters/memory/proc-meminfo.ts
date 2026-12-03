import { readFileSync } from "node:fs";
import type { Memory } from "../../ports/memory.ts";

/** Reads MemTotal and MemAvailable from /proc/meminfo. */
export const procMeminfo: Memory = {
  read() {
    let text: string;
    try {
      text = readFileSync("/proc/meminfo", "utf8");
    } catch {
      return undefined;
    }
    const field = (name: string): number | undefined => {
      const match = new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(text);
      return match === null ? undefined : Number(match[1]) * 1024;
    };
    const totalBytes = field("MemTotal");
    const availableBytes = field("MemAvailable");
    return totalBytes === undefined || availableBytes === undefined ? undefined : { totalBytes, availableBytes };
  },
};
