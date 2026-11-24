import { readFile } from "node:fs/promises";
import type { ProcessIdentity } from "../../schema/run-facts.ts";

export async function identifyProcess(pid: number): Promise<ProcessIdentity> {
  const read = (file: string) => readFile(file, "utf8").catch(() => null);
  const stat = await read(`/proc/${pid}/stat`);
  // Field 22; the name in field 2 may contain spaces and parentheses, so count from its end.
  const startTicks = stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  const bootId = (await read("/proc/sys/kernel/random/boot_id"))?.trim() ?? null;
  return { pid, startTicks, bootId };
}
