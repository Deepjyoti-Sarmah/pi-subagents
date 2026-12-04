import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startFakeProvider, type ProviderRequest, type Reply } from "./support/fake-provider.ts";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "tools/live-trial.ts");

async function run(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [entry, ...args], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
  const status = await new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { status, stdout, stderr };
}

function objects(file: string): Record<string, unknown>[] {
  return fs.readFileSync(file, "utf8").trim().split("\n").map((line): Record<string, unknown> => {
    const value: unknown = JSON.parse(line);
    assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
    return { ...value };
  });
}

function hasToolResult(request: ProviderRequest): boolean {
  return request.messages.some((message) => message.role === "tool");
}

/** Block "good" edits a.txt as asked; block "stray" also writes b.txt, which is outside its allowed paths. */
function script(request: ProviderRequest): Reply {
  if (hasToolResult(request)) return { text: "finished the edit\nDONE" };
  const task = request.messages.find((message) => message.role === "user")?.text ?? "";
  const calls: [string, unknown][] = [["write", { path: "a.txt", content: "new\n" }]];
  if (task.includes("stray")) calls.push(["write", { path: "b.txt", content: "extra\n" }]);
  return { calls, tokens: 1200 + request.n };
}

function setup(t: { after(fn: () => void | Promise<void>): void }, baseUrl: string, provider: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-live-trial-drive-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const source = path.join(directory, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "a.txt"), "old\n");
  const template = path.join(directory, "agent-template");
  fs.mkdirSync(template);
  fs.writeFileSync(path.join(template, "models.json"), JSON.stringify({ providers: {
    fake: { baseUrl, apiKey: "x", api: "openai-completions", models: [{ id: "fake" }] },
  } }));
  const config = path.join(directory, "trial.json");
  const check = ["sh", "-c", "grep -qx new a.txt"];
  fs.writeFileSync(config, JSON.stringify({
    seed: 7, provider, model: "fake", agentTemplate: template, timeoutMs: 60_000,
    subagents: { agents: { writer: { model: "fake/fake", tools: ["read", "write"] } } },
    blocks: [
      { blockId: "good", source, task: "Change a.txt to say new.", check, allowedPaths: ["a.txt"] },
      { blockId: "stray", source, task: "stray: change a.txt to say new.", check, allowedPaths: ["a.txt"] },
    ],
  }));
  return { directory, source, config, output: path.join(directory, "raw.jsonl"), work: path.join(directory, "work") };
}

test("drive runs each block in both arms on copies and collects one row per run", async (t) => {
  const provider = await startFakeProvider(script);
  t.after(() => provider.close());
  const s = setup(t, provider.baseUrl, "fake");
  const result = await run(["drive", "--config", s.config, "--output", s.output, "--work", s.work]);
  assert.equal(result.status, 0, result.stderr);

  assert.equal(fs.readFileSync(path.join(s.source, "a.txt"), "utf8"), "old\n");
  assert.equal(fs.existsSync(path.join(s.source, "b.txt")), false);

  const rows = objects(s.output);
  assert.deepEqual(rows.map((row) => `${row.blockId}/${row.arm}`).sort(), ["good/children", "good/solo", "stray/children", "stray/solo"]);
  for (const row of rows) {
    assert.equal(row.valid, true, JSON.stringify(row));
    assert.equal(typeof row.parentPeakTokens, "number");
    assert.equal(row.claimedDone, true);
    assert.equal(row.terminalState, "done");
    assert.equal(row.groundTruthComplete, row.blockId === "good", JSON.stringify(row));
  }

  const record = objects(path.join(s.work, "trial-record.jsonl"));
  const header = record[0];
  assert.equal(header?.seed, 7);
  const orders = record.filter((item) => item.kind === "block");
  assert.equal(orders.length, 2);
  for (const order of orders) {
    const arms: unknown = order.order;
    assert.ok(Array.isArray(arms));
    assert.deepEqual(arms.map(String).sort(), ["children", "solo"]);
    assert.equal(order.sourceHashBefore, order.sourceHashAfter);
  }

  const first = provider.requests.filter((request) => !hasToolResult(request));
  assert.equal(first.length, 4);
  assert.equal(first.filter((request) => request.tools.includes("subagents_spawn")).length, 2);
});

test("drive refuses a non-fake provider unless the live run is confirmed", async (t) => {
  const provider = await startFakeProvider(script);
  t.after(() => provider.close());
  const s = setup(t, provider.baseUrl, "anthropic");
  const result = await run(["drive", "--config", s.config, "--output", s.output, "--work", s.work]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /live trial needs --confirm-live/);
  assert.equal(provider.requests.length, 0);
  assert.equal(fs.existsSync(s.output), false);
});

test("drive records a parent that ends without DONE as unverified with a reason", async (t) => {
  const provider = await startFakeProvider(() => ({ text: "I stopped here." }));
  t.after(() => provider.close());
  const s = setup(t, provider.baseUrl, "fake");
  const result = await run(["drive", "--config", s.config, "--output", s.output, "--work", s.work]);
  assert.equal(result.status, 0, result.stderr);
  const rows = objects(s.output);
  assert.equal(rows.length, 4);
  for (const row of rows) {
    assert.equal(row.terminalState, "unverified", JSON.stringify(row));
    assert.match(String(row.failureReason), /without claiming DONE/);
  }
});

/** The parent delegates a.txt and ends its turn; it says DONE only after the child's result is delivered. */
function delegating(request: ProviderRequest): Reply {
  const delivered = request.messages.some((message) => message.text.includes("Subagent results"));
  if (request.tools.includes("subagents_spawn")) {
    if (delivered) return { text: "the worker finished\nDONE" };
    if (hasToolResult(request)) return { text: "Delegated; ending my turn." };
    return { calls: [["subagents_spawn", { agent: "writer", task: "Change a.txt to say new.", root: ".", scope: ["a.txt"] }]] };
  }
  if (hasToolResult(request)) return { text: "finished\nDONE" };
  return { calls: [["write", { path: "a.txt", content: "new\n" }]] };
}

test("drive keeps a print-mode parent alive until its child's result is delivered", async (t) => {
  const provider = await startFakeProvider(delegating);
  t.after(() => provider.close());
  const s = setup(t, provider.baseUrl, "fake");
  const result = await run(["drive", "--config", s.config, "--output", s.output, "--work", s.work]);
  assert.equal(result.status, 0, result.stderr);
  const good = objects(s.output).find((row) => row.blockId === "good" && row.arm === "children");
  assert.ok(good);
  assert.equal(good.childRuns, 1, JSON.stringify(good));
  assert.equal(good.terminalState, "done", JSON.stringify(good));
  assert.equal(good.groundTruthComplete, true, JSON.stringify(good));
});

test("drive gives every run one writable auth file outside the template, which a delegated child can lock", async (t) => {
  const provider = await startFakeProvider(delegating);
  t.after(() => provider.close());
  const s = setup(t, provider.baseUrl, "fake");
  const trial: unknown = JSON.parse(fs.readFileSync(s.config, "utf8"));
  assert.ok(typeof trial === "object" && trial !== null && "agentTemplate" in trial && typeof trial.agentTemplate === "string");
  const template = trial.agentTemplate;
  // A dummy file only: the test never reads the real one.
  fs.writeFileSync(path.join(template, "auth.json"), "{}", { mode: 0o600 });
  const result = await run(["drive", "--config", s.config, "--output", s.output, "--work", s.work]);
  assert.equal(result.status, 0, result.stderr);
  const runs = ["good", "stray"].flatMap((block) => ["solo", "children"].map((arm) => path.join(s.work, block, arm, "agent", "auth.json")));
  const good = objects(s.output).find((row) => row.blockId === "good" && row.arm === "children");
  assert.ok(good);
  const journals = fs.readdirSync(path.join(s.work, "good", "children", "agent"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl")).map((name) => fs.readFileSync(path.join(s.work, "good", "children", "agent", name), "utf8")).join("\n");
  assert.match(journals, /"type":"child_started"/);
  assert.doesNotMatch(journals, /EROFS|Credential store/);
  assert.equal(good.childRuns, 1, JSON.stringify(good));
  assert.equal(good.terminalState, "done", JSON.stringify(good));
  const shared = new Set(runs.map((file) => fs.realpathSync(file)));
  assert.equal(shared.size, 1, [...shared].join(", "));
  const [file] = [...shared];
  assert.ok(file !== undefined && !file.startsWith(fs.realpathSync(template) + path.sep), file);
});
