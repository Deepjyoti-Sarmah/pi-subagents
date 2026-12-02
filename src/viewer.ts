// A viewer pane's process (ticket 15): tails one run's event log and draws it. Watch only: it reads nothing else,
// never the private assignment file, and holds no handle to the child.
// Usage: node src/viewer.ts --events <events.jsonl> --run <run id> [--wait-key]
import { parseArgs } from "node:util";
import { Value } from "typebox/value";
import { tailEventLog } from "./adapters/event-log-tail/tail-event-log.ts";
import { emptyView, endingCloses, foldRecord, renderView, type RunView } from "./features/viewer/run-view.ts";
import { RunId } from "./schema/run-id.ts";
import { RunLogRecord } from "./schema/run-log.ts";

const POLL_MS = 200;
const CLEAR = "\x1b[H\x1b[2J";

function parseCommandLine(): { events: string; run: RunId; waitKey: boolean } | string {
  try {
    const { values } = parseArgs({
      options: { events: { type: "string" }, run: { type: "string" }, "wait-key": { type: "boolean", default: false } },
      strict: true, allowPositionals: false,
    });
    if (values.events === undefined || values.events === "") return "--events is required";
    if (!Value.Check(RunId, values.run)) return "--run must be a run id";
    return { events: values.events, run: values.run, waitKey: values["wait-key"] };
  } catch (error: unknown) {
    return String(error);
  }
}

function parseLine(line: string): unknown {
  try {
    const value: unknown = JSON.parse(line);
    return value;
  } catch {
    return null;
  }
}

async function watchRun(events: string, run: RunId, waitKey: boolean): Promise<void> {
  const tail = tailEventLog(events);
  let view: RunView = emptyView;
  let lastSeq = 0;
  let drawn = "";
  const draw = () => {
    const frame = renderView(view, run, Date.now()).join("\n");
    if (frame === drawn) return;
    drawn = frame;
    process.stdout.write(`${CLEAR}${frame}\n`);
  };
  for (;;) {
    for (const line of await tail.readNew()) {
      const record = parseLine(line);
      if (!Value.Check(RunLogRecord, record) || record.run !== run || record.seq <= lastSeq) continue;
      lastSeq = record.seq;
      view = foldRecord(view, record);
    }
    const ending = view.ending;
    if (ending !== null) {
      if (endingCloses(ending.state)) { draw(); return; }
      if (waitKey) {
        process.stdout.write(`${CLEAR}${renderView(view, run, Date.now()).join("\n")}\npress a key to close\n`);
        return waitForKey();
      }
      draw();
      return stayOpen();
    }
    draw();
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function waitForKey(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.once("data", () => resolve());
  process.stdin.once("end", () => resolve());
  return promise;
}

/** Keeps the final state on screen until the pane is closed. */
function stayOpen(): Promise<void> {
  return new Promise(() => { setInterval(() => {}, 1 << 30); });
}

const parsed = parseCommandLine();
if (typeof parsed === "string") {
  process.stderr.write(`viewer: ${parsed}\nusage: viewer --events <events.jsonl> --run <run id> [--wait-key]\n`);
  process.exit(2);
}
await watchRun(parsed.events, parsed.run, parsed.waitKey);
process.exit(0);
