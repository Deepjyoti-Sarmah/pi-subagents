import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createLab, read, sh, within, type Lab } from "./support/lab.ts";
import type { AgentType } from "../src/supervisor.ts";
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
  const escaped = execFileSync("find", ["-P", lab.dir, "-name", "*escaped*", "-print"], { encoding: "utf8" }).trim();
  assert.equal(escaped, "");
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

const NBSP = "\u00a0";

test("a child cannot leave its root through a path that pi would rewrite", async (t) => {
  const calls: ToolCall[] = [];
  const lab = await createLab(t, ({ n }) => ({ calls: n === 0 ? calls : [FINISH] }));
  fs.mkdirSync(path.join(lab.dir, "outside"));
  fs.mkdirSync(path.join(lab.root, `in${NBSP}side`));
  fs.symlinkSync(path.join(lab.dir, "outside"), path.join(lab.root, "in side")); // what pi makes of it
  fs.symlinkSync(`in${NBSP}side`, path.join(lab.root, "ln"));
  fs.symlinkSync("a.txt", path.join(lab.root, "link.txt"));
  calls.push(
    ["write", { path: "link.txt", content: "fine" }], // control: a link inside the root
    ["write", { path: "ln/escaped.txt", content: "x" }],
    ["write", { path: `in${NBSP}side/escaped.txt`, content: "x" }],
  );
  const results = await attempt(lab);
  assert.match(results[0] ?? "", /a\.txt/);
  assert.deepEqual(fs.readdirSync(path.join(lab.dir, "outside")), [], "a child wrote outside its root");
  for (const result of results.slice(1)) assert.match(result, /cannot be named to pi|outside the assignment root/);
});

test("a root whose path pi would rewrite is refused", async (t) => {
  const lab = await createLab(t, () => ({ hang: true }));
  for (const name of [`my${NBSP}root`, "my\u3000root"]) {
    const root = path.join(lab.dir, name);
    fs.mkdirSync(root);
    fs.symlinkSync(root, path.join(lab.dir, "plain"));
    await assert.rejects(lab.supervisor.spawn(lab.assignment({ root })), /root .* Unicode space/);
    await assert.rejects(lab.supervisor.spawn(lab.assignment({ root: path.join(lab.dir, "plain") })), /root .* Unicode space/);
    fs.rmSync(path.join(lab.dir, "plain"));
  }
  assert.deepEqual(lab.supervisor.list(), []);
});

test("pi acts on the path that was judged, not on the one that was asked for", async (t) => {
  const lab = await createLab(t, ({ n }) => ({ calls: n === 0 ? [["write", { path: "sub/../a.txt", content: "x" }]] : [FINISH] }));
  fs.mkdirSync(path.join(lab.root, "sub"));
  const [result] = await attempt(lab);
  assert.match(result ?? "", /\/run\/pi-subagent-[0-9a-f-]+\/workspace\/a\.txt$/, result);
});

const OTHER_NAMES: [string, string, string][] = [
  ["with a straight quote", "it's.txt", "it\u2019s.txt"],
  ["with a composed letter", "caf\u00e9.txt", "cafe\u0301.txt"],
  ["with a plain space before AM", "at 1.00 AM.txt", "at 1.00\u202fAM.txt"],
];
for (const [how, asked, opened] of OTHER_NAMES) {
  test(`a child that asks for a missing file ${how} is not given what another spelling links to`, async (t) => {
    const lab = await createLab(t, ({ n }) => ({ calls: n > 0 ? [FINISH] : [["read", { path: asked }], ["read", { path: "a.txt" }]] }));
    fs.writeFileSync(path.join(lab.dir, "secret.txt"), "top-secret");
    fs.symlinkSync("../secret.txt", path.join(lab.root, opened));
    const results = await attempt(lab);
    assert.equal(JSON.stringify(lab.provider.requests).includes("top-secret"), false, "a child read a secret");
    assert.match(results[0] ?? "", /does not exist/);
    assert.match(results[1] ?? "", /^old/);
  });
}

test("searching shows nothing of git's metadata, at any depth, and all the rest", async (t) => {
  const searcher: AgentType = { model: "fake/fake", tools: ["read", "grep", "find", "ls"] };
  const calls: ToolCall[] = [
    ["grep", { pattern: "xyzzy" }],
    ["grep", { pattern: "xyzzy", path: ".", glob: ".git/**", context: 1 }],
    ["grep", { pattern: "xyzzy", path: "sub", context: 2 }],
    ["find", { pattern: "*onfig*" }],
    ["grep", { pattern: "plugh" }],
    ["find", { pattern: "HEAD" }],
  ];
  const lab = await createLab(t, ({ n }) => ({ calls: n === 0 ? calls : [FINISH] }), { agents: { writer: searcher } });
  for (const git of [".git", "sub/.git"]) {
    fs.mkdirSync(path.join(lab.root, git), { recursive: true });
    fs.writeFileSync(path.join(lab.root, git, "config"), "before\nurl = https://xyzzy-secret@host\nafter plugh\n");
    fs.writeFileSync(path.join(lab.root, git, "HEAD"), "x");
  }
  fs.mkdirSync(path.join(lab.root, "linked"));
  fs.writeFileSync(path.join(lab.root, "linked/.git"), "gitdir: /xyzzy-secret\n");
  fs.writeFileSync(path.join(lab.root, "my.git.txt"), "one\nxyzzy here\nthree\n");
  fs.writeFileSync(path.join(lab.root, "sub/config.txt"), "see .git:1: xyzzy there\n");
  const results = await attempt(lab);
  assert.doesNotMatch(results.join("\n"), /secret|-1- before|plugh$|\.git\/config|\.git\/HEAD/);
  assert.match(results[0] ?? "", /my\.git\.txt:2: xyzzy here/);
  assert.match(results[0] ?? "", /sub\/config\.txt:1: see \.git:1: xyzzy there/);
  assert.match(results[0] ?? "", /left out/);
  assert.match(results[2] ?? "", /config\.txt:1: see/);
  assert.match(results[3] ?? "", /sub\/config\.txt/);
  for (const nothing of [results[1], results[4], results[5]]) assert.match(nothing ?? "", /left out/);
});

test("a child cannot change or read git's metadata below its root", async (t) => {
  const lab = await createLab(t, ({ n }) => ({
    calls: n > 0 ? [FINISH] : [["write", { path: "sub/.git/hooks/x", content: "x" }], ["read", { path: "sub/.git/config" }], ["ls", { path: "sub/.git" }]],
  }));
  fs.mkdirSync(path.join(lab.root, "sub/.git"), { recursive: true });
  fs.writeFileSync(path.join(lab.root, "sub/.git/config"), "xyzzy");
  for (const result of await attempt(lab)) assert.match(result, /off limits/);
  assert.deepEqual(fs.readdirSync(path.join(lab.root, "sub/.git")), ["config"]);
});
