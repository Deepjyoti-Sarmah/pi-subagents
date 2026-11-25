// Append-only evidence ledger: command line. See INTEGRITY.md for what it does and does not prove.
import { parseArgs } from "node:util";
import { GENESIS_HASH } from "./ledger/entry.ts";
import { requireMergeable } from "./ledger/gate.ts";
import { recordRun } from "./ledger/record.ts";
import { Refusal, requireOption } from "./ledger/refusal.ts";
import { readEntries } from "./ledger/store.ts";

function verifyLedger(args: string[]): void {
  const { values } = parseArgs({ args, options: { contains: { type: "string" } } });
  const entries = readEntries();
  if (values.contains !== undefined && !entries.some((entry) => entry.hash === values.contains)) throw new Refusal("a previously saved head is missing: entries were removed or rewritten");
  console.log(`ledger ok: ${entries.length} entries`);
}

function printHead(): void {
  console.log(readEntries().at(-1)?.hash ?? GENESIS_HASH);
}

function gateTicket(args: string[]): void {
  const { values } = parseArgs({ args, options: { ticket: { type: "string" } } });
  requireMergeable(requireOption(values.ticket, "ticket"), readEntries());
}

function runSubcommand(name: string | undefined, args: string[]): void {
  switch (name) {
    case "run": return recordRun(args);
    case "verify": return verifyLedger(args);
    case "head": return printHead();
    case "gate": return gateTicket(args);
    default: throw new Refusal("usage: ledger.ts run|verify|head|gate");
  }
}

/** The file system and the command line are outside the tool, so an error from them is no fault in it. */
function isRefusal(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (error instanceof Refusal || "syscall" in error) return true;
  return "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_");
}

try {
  runSubcommand(process.argv[2], process.argv.slice(3));
} catch (error) {
  console.error(isRefusal(error) ? `refused: ${error.message}` : error);
  process.exitCode = 1;
}
