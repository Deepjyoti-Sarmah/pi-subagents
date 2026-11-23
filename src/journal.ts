// Append-only, fsynced record of run facts.
//
// Format, for recovery (ticket 04):
// - One segment per supervisor: <stateDir>/journal/NNNNNN.jsonl, created exclusively, never reopened for writing.
//   So a torn record can only be the last one of a segment, and nothing is ever appended after it.
// - One JSON object per LF-terminated line: {"seq":1,"t":<epoch ms>,"type":...,...,"sum":"<sha256>"}.
//   `seq` starts at 1 and is contiguous. `sum` is the last member and covers the line's bytes without it:
//   sha256 of everything before `,"sum":` followed by `}`.
// - Record 1 is supervisor_opened, which identifies the writing process. A clean segment ends in supervisor_closed.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";

export interface Journal {
  /** Resolves once the record is durable. Records are durable in the order of the calls. */
  append(type: string, facts: Readonly<Record<string, unknown>>): Promise<void>;
  close(): Promise<void>;
}

export class JournalFailed extends Error {}

export async function openJournal(stateDir: string): Promise<Journal> {
  const dir = path.join(stateDir, "journal");
  await makeDurableDirectory(dir);
  const file = await createSegment(dir);
  await syncDirectory(dir);

  let seq = 0;
  let failure: JournalFailed | null = null;
  let tail: Promise<void> = Promise.resolve();

  async function write(type: string, facts: Readonly<Record<string, unknown>>): Promise<void> {
    if (failure) throw failure;
    const body = JSON.stringify({ seq: seq + 1, t: Date.now(), type, ...facts });
    const sum = createHash("sha256").update(body).digest("hex");
    try {
      await file.appendFile(`${body.slice(0, -1)},"sum":"${sum}"}\n`);
      await file.sync();
    } catch (error) {
      // After a failed write or fsync nothing is known about what is on disk, so nothing may follow it.
      throw (failure = new JournalFailed(`journal write failed: ${String(error)}`, { cause: error }));
    }
    seq += 1;
  }

  return {
    append(type, facts) {
      const written = tail.then(() => write(type, facts));
      tail = written.catch(() => {});
      return written;
    },
    async close() {
      await tail;
      await file.close();
    },
  };
}

async function createSegment(dir: string): Promise<fs.FileHandle> {
  const taken = (await fs.readdir(dir)).map((name) => Number.parseInt(name, 10)).filter(Number.isInteger);
  for (let n = Math.max(0, ...taken) + 1; ; n++) {
    try {
      return await fs.open(path.join(dir, `${String(n).padStart(6, "0")}.jsonl`), "ax", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Creates `dir` and makes every directory entry on the way to it durable. */
async function makeDurableDirectory(dir: string): Promise<void> {
  const first = await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (first === undefined) return;
  for (let at = dir; at !== path.dirname(first); ) {
    at = path.dirname(at);
    await syncDirectory(at);
  }
}

async function syncDirectory(dir: string): Promise<void> {
  const handle = await fs.open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}
