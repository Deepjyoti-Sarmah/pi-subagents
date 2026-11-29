// Append-only, fsynced record of run facts.
//
// Format, for recovery (ticket 04):
// - One segment per supervisor: <stateDir>/journal/NNNNNN.jsonl, created exclusively, never reopened for writing.
//   So a torn record can only be the last one of a segment, and nothing is ever appended after it.
// - One JSON object per LF-terminated line: {"seq":1,"prev":"<sha256>","t":<epoch ms>,"type":...,...,"sum":"<sha256>"}.
//   `seq` starts at 1 and is contiguous. `sum` is the last member and covers the line's bytes without it:
//   sha256 of everything before `,"sum":` followed by `}`.
//   `prev` is the previous record's `sum`, or 64 zeros in record 1: each segment is its own chain.
// - Record 1 is supervisor_opened, which identifies the writing process. A clean segment ends in supervisor_closed.
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { Value } from "typebox/value";
import type { Journal } from "../../ports/journal.ts";
import { RunFact, SupervisorFact } from "../../schema/run-facts.ts";
import { SystemError } from "../../schema/system-error.ts";

class JournalFailed extends Error {}

export async function openJournal(stateDir: string): Promise<Journal> {
  const dir = path.join(stateDir, "journal");
  await makeDurableDirectory(dir);
  const records = await validateSegments(dir);
  const file = await createSegment(dir);
  await syncDirectory(dir);

  let seq = 0;
  let prev = "0".repeat(64);
  let failure: JournalFailed | null = null;
  let tail: Promise<void> = Promise.resolve();

  async function write(fact: Parameters<Journal["append"]>[0]): Promise<void> {
    if (failure) throw failure;
    const body = JSON.stringify({ seq: seq + 1, prev, t: Date.now(), ...fact });
    const sum = createHash("sha256").update(body).digest("hex");
    try {
      await file.appendFile(`${body.slice(0, -1)},"sum":"${sum}"}\n`);
      await file.sync();
    } catch (error) {
      // After a failed write or fsync nothing is known about what is on disk, so nothing may follow it.
      throw (failure = new JournalFailed(`journal write failed: ${String(error)}`, { cause: error }));
    }
    seq += 1;
    prev = sum;
  }

  return {
    records,
    append(fact) {
      const written = tail.then(() => write(fact));
      tail = written.catch(() => {});
      return written;
    },
    async close() {
      await tail;
      await file.close();
    },
  };
}

async function validateSegments(dir: string): Promise<Record<string, unknown>[]> {
  const records: Record<string, unknown>[] = [];
  const names = (await fs.readdir(dir)).filter((name) => /^\d{6}\.jsonl$/.test(name)).sort();
  for (const name of names) {
    const data = await fs.readFile(path.join(dir, name), "utf8");
    const complete = data.endsWith("\n") ? data : data.slice(0, data.lastIndexOf("\n") + 1);
    const lines = complete.split("\n").filter(Boolean);
    let previous = "0".repeat(64);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const match = /^(\{.*),"sum":"([0-9a-f]{64})"\}$/.exec(line);
      if (!match || createHash("sha256").update(`${match[1]}}`).digest("hex") !== match[2]) {
        throw new Error(`journal corruption in ${name} record ${index + 1}`);
      }
      let record: unknown;
      try { record = parseJson(line); } catch { throw new Error(`journal corruption in ${name} record ${index + 1}`); }
      if (typeof record !== "object" || record === null || !("seq" in record) || !("prev" in record)
        || record.seq !== index + 1 || record.prev !== previous) {
        throw new Error(`journal corruption in ${name} record ${index + 1}`);
      }
      const fact: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key !== "seq" && key !== "prev" && key !== "t" && key !== "sum") fact[key] = value;
      }
      if (!Value.Check(RunFact, fact) && !Value.Check(SupervisorFact, fact)) {
        throw new Error(`journal corruption in ${name} record ${index + 1}`);
      }
      records.push(record);
      previous = match[2];
    }
  }
  return records;
}

function parseJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  return parsed;
}

async function createSegment(dir: string): Promise<fs.FileHandle> {
  const taken = (await fs.readdir(dir)).map((name) => Number.parseInt(name, 10)).filter(Number.isInteger);
  for (let n = Math.max(0, ...taken) + 1; ; n++) {
    try {
      return await fs.open(path.join(dir, `${String(n).padStart(6, "0")}.jsonl`), "ax", 0o600);
    } catch (error) {
      if (!Value.Check(SystemError, error) || error.code !== "EEXIST") throw error;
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
