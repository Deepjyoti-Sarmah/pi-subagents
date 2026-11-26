// A script in place of pi, for what the real one does not do on demand.
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

export const CLAIM = { status: "done", summary: "s", evidence: "e" };

/** A pi that runs `onPrompt` when prompted and exits when its input ends, after `onEnd`. */
export function fakePi(t: TestContext, onPrompt: string, onEnd = ""): string[] {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync("/tmp"), "pi-subagents-fake-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "pi.mjs");
  fs.writeFileSync(file, `
import { spawn } from "node:child_process";
import fs from "node:fs";
const line = (record) => JSON.stringify(record) + "\\n";
const send = (record) => fs.writeSync(1, line(record));
const finish = (details, isError = false) => ({ type: "tool_execution_end", toolName: "finish", isError, result: { details } });
const stopped = { type: "message_end", message: { role: "assistant", stopReason: "stop" } };
const settled = { type: "agent_settled" };
const claim = ${JSON.stringify(CLAIM)};
let prompts = 0;
let input = "";
process.stdin.on("data", (chunk) => {
  input += chunk.toString();
  for (;;) {
    const newline = input.indexOf("\\n");
    if (newline < 0) return;
    const command = JSON.parse(input.slice(0, newline));
    input = input.slice(newline + 1);
    if (command.type === "prompt") { ${onPrompt} }
  }
});
process.stdin.on("end", () => { ${onEnd}; process.exit(0); });
`);
  return [process.execPath, file];
}

/** A pi that claims done once, then settles without a claim if a failed check asks for repair. */
export const claimingPi = (t: TestContext): string[] => fakePi(t, "if (prompts++ === 0) { send(finish(claim)); send(stopped); send(settled); } else { send(stopped); send(settled); }");
