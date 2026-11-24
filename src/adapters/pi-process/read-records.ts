// JSON records, one a line, from a process that is not trusted to send reasonable ones.

/** Far above what pi sends: its tools cut their output at 50 KiB, though a message may hold a few images of some MB. */
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const LF = 10;

/** Splits on LF only: U+2028 and U+2029 are legal inside JSON strings. Lines that are not JSON are skipped. */
export function readRecords(
  stream: NodeJS.ReadableStream,
  onRecord: (record: unknown) => void,
  onExcess: (maxBytes: number) => void,
): void {
  let parts: Buffer[] = [];
  let length = 0;
  const onData = (data: Buffer) => {
    let start = 0;
    for (let end = data.indexOf(LF); end !== -1; end = data.indexOf(LF, start)) {
      const record = parseJson(Buffer.concat([...parts, data.subarray(start, end)]).toString("utf8"));
      if (record !== undefined) onRecord(record);
      parts = [];
      length = 0;
      start = end + 1;
    }
    parts.push(data.subarray(start));
    length += data.length - start;
    if (length <= MAX_RECORD_BYTES) return;
    parts = [];
    stream.off("data", onData);
    stream.resume(); // what it still sends is thrown away
    onExcess(MAX_RECORD_BYTES);
  };
  stream.on("data", onData);
}

function parseJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}
