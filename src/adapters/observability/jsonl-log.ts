import fs from "node:fs/promises";
import path from "node:path";
import type { RunId } from "../../schema/run-id.ts";
import type { RunLogEvent, RunLogger } from "../../ports/observability.ts";
import { Value } from "typebox/value";
import { RunId as RunIdSchema } from "../../schema/run-id.ts";

const MAX_BYTES = 1_048_576;
const ROTATIONS = 3;

interface LogRecord extends RunLogEvent {
  run: RunId;
  seq: number;
  wallTime: number;
  monotonicTime: number;
  kind: "transition";
  historyGap?: true;
}

/** Best-effort observability. Journal writes remain the authority for admission and recovery. */
export async function openJsonlLog(stateDir: string): Promise<RunLogger> {
  const directory = path.join(stateDir, "logs");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.chmod(directory, 0o700);
  const file = path.join(directory, "events.jsonl");
  const sequences = new Map<RunId, number>();
  let tail: Promise<void> = Promise.resolve();
  let gap = false;
  let available = true;
  const existing = (await fs.readdir(directory)).filter((name) => /^events\.jsonl(?:\.\d+)?$/.test(name)).sort();
  gap = existing.some((name) => name !== "events.jsonl");
  for (const name of existing) {
    const contents = await fs.readFile(path.join(directory, name), "utf8").catch(() => "");
    for (const line of contents.split("\n")) {
      if (!line) continue;
      let value: unknown;
      try { value = parseJson(line); } catch { gap = true; continue; }
      if (typeof value !== "object" || value === null || !("run" in value) || !Value.Check(RunIdSchema, value.run)
        || !("seq" in value) || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) {
        gap = true;
        continue;
      }
      const run = Value.Parse(RunIdSchema, value.run);
      sequences.set(run, Math.max(sequences.get(run) ?? 0, value.seq));
    }
  }

  async function rotate(incoming: number): Promise<boolean> {
    let size = 0;
    try { size = (await fs.stat(file)).size; } catch (error: unknown) {
      if (!isMissing(error)) throw error;
    }
    if (size + incoming <= MAX_BYTES) return false;
    await fs.rm(`${file}.${ROTATIONS}`, { force: true });
    for (let index = ROTATIONS - 1; index >= 1; index -= 1) {
      await fs.rename(`${file}.${index}`, `${file}.${index + 1}`).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    }
    await fs.rename(file, `${file}.1`).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    gap = true;
    return true;
  }

  return {
    append(run: RunId, event: RunLogEvent): Promise<void> {
      const next = tail.then(async () => {
        const record: LogRecord = {
          ...event,
          kind: "transition",
          run,
          seq: (sequences.get(run) ?? 0) + 1,
          wallTime: Date.now(),
          monotonicTime: Number(process.hrtime.bigint()) / 1_000_000,
          ...(gap ? { historyGap: true } : {}),
        };
        let line = `${JSON.stringify(record)}\n`;
        if (await rotate(Buffer.byteLength(line))) {
          record.historyGap = true;
          line = `${JSON.stringify(record)}\n`;
        }
        try {
          await appendLine(file, line);
        } catch (error: unknown) {
          if (!isNoSpace(error)) throw error;
          await fs.rm(`${file}.${ROTATIONS}`, { force: true });
          gap = true;
          if (isTerminal(event.to)) {
            const final = {
              event: event.event, from: event.from, to: event.to, ...(event.reason === undefined ? {} : { reason: event.reason }),
              kind: "transition", run, seq: record.seq, wallTime: record.wallTime, monotonicTime: record.monotonicTime, historyGap: true,
            };
            await appendLine(file, `${JSON.stringify(final)}\n`);
          } else {
            available = false;
            return;
          }
        }
        available = true;
        gap = false;
        sequences.set(run, record.seq);
      });
      tail = next.catch(() => { available = false; gap = true; });
      return next;
    },
    status: () => ({ available, gap }),
  };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isNoSpace(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOSPC";
}

function parseJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

function isTerminal(state: string): boolean {
  return ["done", "unverified", "blocked", "failed", "cancelled", "timed_out", "crashed", "interrupted"].includes(state);
}

async function appendLine(file: string, line: string): Promise<void> {
  const handle = await fs.open(file, "a", 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(line);
  } finally {
    await handle.close();
  }
}
