// JSON records, one a line, from a process that is not trusted to send reasonable ones.

/** Far above what pi sends: its tools cut their output at 50 KiB, though a message may hold a few images of some MB. */
const MAX_RECORD_BYTES = 32 * 1024 * 1024;
const LF = 10;

/** Returns what takes the data. Splits on LF only: U+2028 and U+2029 are legal inside JSON strings. Skips lines that are not JSON. */
export function createRecordReader(onRecord: (record: unknown) => void, onExcess: (maxBytes: number) => void): (data: Uint8Array) => void {
  let parts: Uint8Array[] = [];
  let length = 0;
  let exceeded = false;
  return (data) => {
    if (exceeded) return;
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
    exceeded = true;
    onExcess(MAX_RECORD_BYTES);
  };
}

function parseJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}
