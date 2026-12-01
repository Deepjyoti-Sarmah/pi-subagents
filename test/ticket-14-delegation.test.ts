import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startFakeProvider } from "./support/fake-provider.ts";

const root = path.resolve(import.meta.dirname, "..");
const PI_CLI = path.join(os.homedir(), ".pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
const SOURCE = path.join(root, "src/extension.ts");
const spec11 = path.join(root, "docs/evidence/ticket-11-blocks/blocks.json");

function temp(t: { after(fn: () => void): void }): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ticket-14-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null && !Array.isArray(value));
  return { ...value };
}

test("build gives the children arm an agent type that runs the trial model", (t) => {
  const directory = temp(t);
  const out = path.join(directory, "corpus");
  const built = spawnSync(process.execPath, [path.join(root, "tools/trial-blocks.ts"), "build", "--spec", spec11, "--out", out, "--seed", "1", "--provider", "p", "--model", "m"], { cwd: root, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const subagents = record(record(JSON.parse(fs.readFileSync(path.join(out, "trial.json"), "utf8"))).subagents);
  assert.deepEqual(record(record(subagents.agents).worker).model, "p/m");
});

test("drive refuses a children arm whose subagents.json defines no agent type", (t) => {
  const directory = temp(t);
  const config = path.join(directory, "trial.json");
  fs.mkdirSync(path.join(directory, "agent"));
  fs.writeFileSync(config, JSON.stringify({ seed: 1, provider: "p", model: "m", agentTemplate: path.join(directory, "agent"), timeoutMs: 1000, subagents: {}, blocks: [{ blockId: "b", task: "x", source: directory, check: ["true"], allowedPaths: [] }] }));
  const result = spawnSync(process.execPath, [path.join(root, "tools/live-trial.ts"), "drive", "--config", config, "--output", path.join(directory, "raw.jsonl"), "--work", path.join(directory, "work")], { cwd: root, encoding: "utf8" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /at least one agent type/);
});

test("the parent sees distinct tool summaries and the configured agent types in the spawn tool", async (t) => {
  const dir = temp(t);
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir);
  const provider = await startFakeProvider(() => ({ text: "ready" }));
  fs.writeFileSync(path.join(agentDir, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: provider.baseUrl, apiKey: "x", api: "openai-completions", models: [{ id: "fake" }] } } }));
  fs.writeFileSync(path.join(agentDir, "subagents.json"), JSON.stringify({ agents: { worker: { model: "fake/fake", tools: ["read", "write"] } } }));
  const child = spawn(process.execPath, [PI_CLI, "--mode", "rpc", "--no-session", "--provider", "fake", "--model", "fake", "--extension", SOURCE], {
    cwd: dir, env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null && child.pid !== undefined) child.kill("SIGKILL");
    await provider.close();
  });
  child.stdin.write(`${JSON.stringify({ id: "p", type: "prompt", message: "hi" })}\n`);
  const request = await provider.arrived(0);
  assert.match(request.toolDescriptions.subagents_spawn ?? "", /Agent types: worker\./);
  assert.match(request.toolDescriptions.subagents_spawn ?? "", /fresh context/);
  const system = request.messages.filter((message) => message.role === "system" || message.role === "developer").map((message) => message.text).join("\n");
  const lines = system.split("\n").filter((line) => /^- subagents_[a-z]+: /.test(line));
  assert.equal(lines.length, 6);
  assert.equal(new Set(lines.map((line) => line.slice(line.indexOf(":")))).size, 6, "each subagent tool has its own summary");
});
