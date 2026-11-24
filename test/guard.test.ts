import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, read, sh, within, type Lab } from "./support/lab.ts";
import type { ToolCall } from "./support/fake-provider.ts";

/** Runs one batch of tool calls, then finishes. Returns the result text of each call. */
async function attempt(lab: Lab, scope?: string[]): Promise<string[]> {
  const { id } = await lab.supervisor.spawn(lab.assignment({ check: sh("true"), ...(scope ? { scope } : {}) }));
  await within(lab.supervisor.wait([id]), "wait");
  const messages = lab.provider.requests[1]?.messages ?? [];
  return messages.filter((m) => m.role === "tool").map((m) => m.text);
}
const FINISH: ToolCall = ["finish", { status: "done", summary: "s", evidence: "e" }];

test("a child cannot read or write outside its root", async (t) => {
  const calls: ToolCall[] = [];
  const lab = await createLab(t, ({ n }) => ({ calls: n === 0 ? calls : [FINISH] }));
  fs.writeFileSync(path.join(lab.dir, "secret.txt"), "top-secret");
  fs.mkdirSync(path.join(lab.dir, "root-sibling"));
  fs.symlinkSync(lab.dir, path.join(lab.root, "up"));
  fs.symlinkSync(path.join(lab.dir, "escaped.txt"), path.join(lab.root, "dangling"));
  calls.push(
    ["read", { path: "a.txt" }], // control: the tool itself works
    ["write", { path: "new/in.txt", content: "fine" }],
    ["read", { path: "../secret.txt" }],
    ["read", { path: path.join(lab.dir, "secret.txt") }],
    ["read", { path: "up/secret.txt" }],
    ["ls", { path: ".." }],
    ["write", { path: "../escaped.txt", content: "x" }],
    ["write", { path: "~/escaped.txt", content: "x" }],
    ["write", { path: `file://${lab.dir}/escaped.txt`, content: "x" }],
    ["write", { path: "@../escaped.txt", content: "x" }],
    ["write", { path: "up/new/escaped.txt", content: "x" }],
    ["write", { path: "dangling", content: "x" }],
    ["write", { path: "../root-sibling/escaped.txt", content: "x" }],
  );
  const results = await attempt(lab);
  assert.equal(results.length, calls.length);
  assert.match(results[0] ?? "", /^old/);
  assert.equal(read(lab.root, "new/in.txt"), "fine");
  for (const result of results.slice(2)) assert.match(result, /outside the assignment root/);
  assert.equal(JSON.stringify(lab.provider.requests).includes("top-secret"), false);
  const escaped = fs.readdirSync(lab.dir, { recursive: true }).filter((name) => String(name).includes("escaped"));
  assert.deepEqual(escaped, []);
});

test("a child cannot change git metadata, or files outside its scope, but can read them", async (t) => {
  const lab = await createLab(t, ({ n }) => ({
    calls: n > 0 ? [FINISH] : [
      ["write", { path: "a.txt", content: "good" }],
      ["write", { path: "lib/x.txt", content: "good" }],
      ["write", { path: "library.txt", content: "bad" }],
      ["edit", { path: "b.txt", edits: [{ oldText: "old", newText: "bad" }] }],
      ["write", { path: ".git/hooks/post-commit", content: "bad" }],
      ["read", { path: "b.txt" }],
    ],
  }));
  fs.mkdirSync(path.join(lab.root, ".git"));
  fs.writeFileSync(path.join(lab.root, "b.txt"), "old b");
  const results = await attempt(lab, ["a.txt", "lib", ".git"]);
  assert.deepEqual(results.map((r) => /scope|git/.test(r)), [false, false, true, true, true, false]);
  assert.match(results[5] ?? "", /old b/);
  assert.equal(read(lab.root, "a.txt"), "good");
  assert.equal(read(lab.root, "lib/x.txt"), "good");
  assert.equal(read(lab.root, "b.txt"), "old b");
  assert.deepEqual(fs.readdirSync(lab.root).sort(), [".git", "a.txt", "b.txt", "lib"]);
  assert.deepEqual(fs.readdirSync(path.join(lab.root, ".git")), []);
});

test("a child is given exactly the tools of its agent type, and finish", async (t) => {
  const lab = await createLab(t, () => ({ calls: [FINISH] }));
  await attempt(lab);
  assert.deepEqual(lab.provider.requests[0]?.tools.sort(), ["edit", "finish", "ls", "read", "write"]);
});
