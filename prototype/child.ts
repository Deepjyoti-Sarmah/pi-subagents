// Loaded into the child only: finish tool, check tool, path guard, request budget.
import fs from "node:fs"; import path from "node:path"; import { spawnSync, spawn } from "node:child_process";
export default function (pi: any) {
  const cfg = JSON.parse(process.env.SA_CFG!); const root = fs.realpathSync(cfg.root);
  let requests = 0, forced = false, finished = false, noticed = false;
  const S = (description: string) => ({ type: "string", description });
  if (cfg.contract) pi.registerTool({ name: "finish", label: "Finish", description: "Submit the final result. This is the ONLY way to complete the assignment. status=done only if the work is complete; status=blocked for a concrete blocker, stating what you tried.",
    parameters: { type: "object", properties: { status: { type: "string", enum: ["done", "blocked"] }, summary: S("what was done, or the exact blocker"), evidence: S("checks run and their outcome") }, required: ["status", "summary", "evidence"] },
    async execute(_i: any, p: any) {
      if (!String(p.summary).trim()) throw new Error("summary is empty; call finish again with a real summary");
      finished = true; return { content: [{ type: "text", text: "recorded" }], details: p, terminate: true };
    } });
  if (cfg.check) pi.registerTool({ name: "check", label: "Check", description: "Run this assignment's fixed check command and return its output.", parameters: { type: "object", properties: {} },
    execute(_i: any, _p: any, signal: any) { return new Promise((res) => { const c = spawn(cfg.check[0], cfg.check.slice(1), { stdio: ["ignore", "pipe", "pipe"], signal }); let o = ""; c.stdout.on("data", (d: any) => o += d); c.stderr.on("data", (d: any) => o += d); c.on("error", (e: any) => o += String(e)); c.on("close", (code: any) => res({ content: [{ type: "text", text: `exit=${code}\n${o.slice(-6000)}` }], details: { code } })); }); } });
  if (cfg.sh) pi.registerTool({ name: "sh", label: "Shell", description: "Run a bash command in the repository inside a sandbox (no network, no home directory, 120s limit). Use for bulk edits and inspection.", parameters: { type: "object", properties: { command: S("bash command") }, required: ["command"] },
    execute(_i: any, p: any, signal: any) { return new Promise((res) => { const c = spawn(cfg.sh[0], [...cfg.sh.slice(1), p.command], { stdio: ["ignore", "pipe", "pipe"], signal }); let o = ""; const t = setTimeout(() => c.kill("SIGKILL"), 120000); c.stdout.on("data", (d: any) => o.length < 2e5 && (o += d)); c.stderr.on("data", (d: any) => o.length < 2e5 && (o += d)); c.on("error", (e: any) => o += String(e)); c.on("close", (code: any) => { clearTimeout(t); res({ content: [{ type: "text", text: `exit=${code}\n${o.slice(-8000)}` }], details: { code } }); }); }); } });
  const inside = (q: string) => { let p = path.resolve(root, q.replace(/^@/, "")); let tail = ""; for (;;) { try { const r = path.join(fs.realpathSync(p), tail); return r === root || r.startsWith(root + path.sep) ? r : null; } catch { tail = path.join(path.basename(p), tail); const up = path.dirname(p); if (up === p) return null; p = up; } } };
  pi.on("tool_call", (e: any) => {
    if (["finish", "check", "sh"].includes(e.toolName)) return forced && e.toolName !== "finish" ? { block: true, reason: "budget exhausted: call finish" } : undefined;
    if (forced) return { block: true, reason: "budget exhausted: call finish" };
    if (!cfg.tools.includes(e.toolName)) return { block: true, reason: "tool not allowed" };
    const r = inside(String(e.input?.path ?? ".")); if (!r) return { block: true, reason: "outside root" };
    const rel = path.relative(root, r);
    if (rel.split(path.sep)[0] === ".git") return { block: true, reason: ".git is off limits" };
    if (["write", "edit"].includes(e.toolName) && !cfg.writable.some((w: string) => new RegExp(w).test(rel))) return { block: true, reason: `not in writable set: ${rel}` };
  });
  pi.on("before_provider_request", (e: any) => {
    if (!forced || !cfg.contract) return;
    return { ...e.payload, tool_choice: e.payload.input ? { type: "function", name: "finish" } : { type: "function", function: { name: "finish" } } };
  });
  pi.on("turn_end", (_e: any, ctx: any) => {
    requests++; if (finished || !cfg.budget) return;
    if (requests >= Math.ceil(cfg.budget * 1.5) + 3) return ctx.abort();
    if (requests >= Math.ceil(cfg.budget * 1.5) && !forced && cfg.contract) { forced = true; pi.setActiveTools(["finish"]); pi.sendMessage({ customType: "budget", content: "Budget exhausted. Call finish NOW with what you have; status=blocked if incomplete.", display: false }, { deliverAs: "steer", triggerTurn: true }); }
    else if (requests >= cfg.budget && !noticed) { noticed = true; pi.sendMessage({ customType: "budget", content: `You have used ${requests} requests. Wrap up.`, display: false }, { deliverAs: "steer" }); }
  });
}
