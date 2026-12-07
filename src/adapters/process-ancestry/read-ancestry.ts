// The names of this process's ancestors, nearest first, read from /proc. Empty where /proc cannot be read.
import { readFileSync } from "node:fs";

const MAX_DEPTH = 64;

export function readAncestry(pid: number = process.pid): string[] {
  const names: string[] = [];
  let current = pid;
  for (let depth = 0; depth < MAX_DEPTH && current > 1; depth++) {
    let stat: string;
    try { stat = readFileSync(`/proc/${current}/stat`, "utf8"); } catch { return names; }
    // "pid (comm) state ppid ...": comm may hold spaces and parentheses, so split at the last ")".
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open < 0 || close < open) return names;
    const parent = Number(stat.slice(close + 2).split(" ")[1]);
    if (current !== pid) names.push(stat.slice(open + 1, close));
    if (!Number.isInteger(parent) || parent <= 0) return names;
    current = parent;
  }
  return names;
}
