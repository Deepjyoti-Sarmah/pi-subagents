// Reads an event log that a writer appends to and rotates (events.jsonl -> .1 -> .2 -> .3 at 1 MiB, see jsonl-log.ts).
import fs from "node:fs/promises";

const ROTATIONS = 3;

interface Position { ino: number; offset: number }

export interface EventLogTail {
  /** Complete lines written since the last call, oldest first. The first call starts at the oldest rotation. */
  readNew(): Promise<string[]>;
}

export function tailEventLog(file: string): EventLogTail {
  let position: Position | null = null;
  let partial = "";

  async function readFrom(name: string, offset: number): Promise<{ text: string; end: number }> {
    const handle = await fs.open(name, "r");
    try {
      const { size } = await handle.stat();
      if (size <= offset) return { text: "", end: offset };
      const buffer = Buffer.alloc(size - offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      return { text: buffer.subarray(0, bytesRead).toString("utf8"), end: offset + bytesRead };
    } finally {
      await handle.close();
    }
  }

  async function inodeOf(name: string): Promise<number | null> {
    try { return (await fs.stat(name)).ino; } catch (error: unknown) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  /** The renamed file that still has `ino`, if the writer has not rotated it away. */
  async function findRotated(ino: number): Promise<string | null> {
    for (let index = 1; index <= ROTATIONS; index += 1) {
      if (await inodeOf(`${file}.${index}`) === ino) return `${file}.${index}`;
    }
    return null;
  }

  function takeLines(text: string): string[] {
    const lines = (partial + text).split("\n");
    partial = lines.pop() ?? "";
    return lines.filter((line) => line.length > 0);
  }

  return {
    async readNew() {
      const lines: string[] = [];
      if (position === null) {
        for (let index = ROTATIONS; index >= 1; index -= 1) {
          const rotated = `${file}.${index}`;
          if (await inodeOf(rotated) === null) continue;
          lines.push(...takeLines((await readFrom(rotated, 0)).text));
          partial = ""; // a torn last line of a rotated file is never completed
        }
      }
      const current = await inodeOf(file);
      if (position !== null && position.ino !== current) {
        const rotated = await findRotated(position.ino);
        if (rotated !== null) lines.push(...takeLines((await readFrom(rotated, position.offset)).text));
        partial = "";
        position = null;
      }
      if (current === null) return lines;
      const read = await readFrom(file, position?.offset ?? 0).catch((error: unknown) => {
        if (isMissing(error)) return { text: "", end: 0 };
        throw error;
      });
      position = { ino: current, offset: read.end };
      lines.push(...takeLines(read.text));
      return lines;
    },
  };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
