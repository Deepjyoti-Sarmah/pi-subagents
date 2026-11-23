// Parent-side driver. Exactly one terminal state: done | blocked | failed | cancelled | timed_out | crashed
import { spawn, spawnSync } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
const REL = "/home/deepjyoti/.pi/agent/install/releases/1.6.0/node_modules/@earendil-works/pi-coding-agent";
export const CLI = path.join(REL, JSON.parse(fs.readFileSync(path.join(REL, "package.json"))).bin.pi);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SYS = `You are a subagent with one assignment. While work remains, every turn must include a tool call. Never end on a plan, a promise or a question. When the work is complete, call finish with status=done. Giving up is a last resort: never because the work is large, repetitive, uncertain or because a check still fails. Only if truly blocked (contradictory requirements, missing access), call finish with status=blocked, what you tried and the exact blocker. Do not report done for work you have not verified.`;
const REMIND = (n, m) => `Your last turn ended without finish, so the assignment is still open. Reminder ${n} of ${m}. If work remains, continue with the next tool call. If it is complete, call finish status=done. Only for a concrete blocker, call finish status=blocked.`;
export function run(o) { // {root, task, tools, writable, contract, check, accept, budget, model, thinking, env, idleMs, wallMs, reminders, repairs, signal}
  return new Promise(async (resolve) => {
    const tr = { challenges: 0, requests: 0, reminders: 0, repairs: 0, tools: {}, tokens: 0, cost: 0, t0: Date.now(), finishes: [], blockedCalls: 0 };
    const tools = [...o.tools, ...(o.contract ? ["finish"] : []), ...(o.check ? ["check"] : []), ...(o.sh ? ["sh"] : [])];
    const args = [CLI, "--mode", "rpc", ...(o.sessionDir ? ["--session-dir", o.sessionDir] : ["--no-session"]), "-ne", "-ns", "-np", "-nc", "-na", "--no-mcp", "--model", o.model, ...(o.thinking ? ["--thinking", o.thinking] : []), "--tools", tools.join(","), "-e", path.join(import.meta.dirname, "child.ts"), ...(o.contract ? ["--append-system-prompt", SYS] : [])];
    const p = spawn(process.execPath, args, { cwd: o.root, env: { ...o.env, SA_CFG: JSON.stringify({ root: o.root, tools: o.tools, writable: o.writable ?? [], contract: !!o.contract, check: o.check, sh: o.sh, budget: o.budget }) }, stdio: ["pipe", "pipe", "pipe"] });
    let finish = null, last = null, settled = null, exit = null, over = false, lastEv = Date.now(), err = "", buf = "", inflightCheck = 0;
    const end = (state, extra = {}) => { if (over) return; over = true; clearInterval(tick); o.signal?.removeEventListener("abort", onAbort); try { p.stdin.end(); } catch {} setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 1500).unref(); resolve({ state, ...extra, finish, ms: Date.now() - tr.t0, ...tr }); };
    const onAbort = () => end("cancelled"); if (o.signal?.aborted) return end("cancelled"); o.signal?.addEventListener("abort", onAbort);
    const tick = setInterval(() => { if (Date.now() - tr.t0 > (o.wallMs ?? 600000)) end("timed_out", { why: "wall" }); else if (!inflightCheck && Date.now() - lastEv > (o.idleMs ?? 120000)) end("timed_out", { why: "idle" }); }, 100);
    p.stdin.on("error", () => {}); p.stderr.on("data", (d) => (err += d)); p.on("error", (e) => end("failed", { why: "spawn " + e }));
    p.on("exit", (code, sig) => { exit = { code, sig }; end("crashed", { why: `exit ${code} ${sig} ${err.slice(-200)}` }); });
    p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); let e; try { e = JSON.parse(l); } catch { continue; } lastEv = Date.now();
      if (e.type === "response" && e.success === false) end("failed", { why: "rpc: " + e.error });
      if (e.type === "tool_execution_start") { inflightCheck++; tr.tools[e.toolName] = (tr.tools[e.toolName] ?? 0) + 1; }
      if (e.type === "tool_execution_end") { inflightCheck--; if (e.isError) tr.blockedCalls++; if (e.toolName === "finish" && !e.isError) { finish = e.result.details; tr.finishes.push(finish.status); } }
      if (e.type === "message_end" && e.message.role === "assistant") { last = e.message; tr.requests++; tr.tokens += e.message.usage?.totalTokens ?? 0; tr.cost += e.message.usage?.cost?.total ?? 0; }
      if (e.type === "agent_settled") settled?.(); } });
    const send = async (m) => { const w = new Promise((r) => (settled = r)); finish = null; last = null; p.stdin.write(JSON.stringify({ id: "p", type: "prompt", message: m }) + "\n"); await w; };
    const text = () => (last?.content ?? []).map((c) => c.text ?? "").join("");
    await send(o.task);
    for (;;) {
      if (over) return;
      if (!finish && last?.stopReason === "error") return end("failed", { why: last.errorMessage }); // never remind into a dead provider
      if (!finish && last?.stopReason === "aborted") return end("failed", { why: "budget" });
      if (!o.contract) return text().trim() ? end("done", { text: text() }) : end("failed", { why: "empty", text: "" });
      if (!finish) { if (tr.reminders >= (o.reminders ?? 3)) return end("failed", { why: "no finish after reminders", text: text() }); tr.reminders++; await send(REMIND(tr.reminders, o.reminders ?? 3)); continue; }
      if (finish.status === "blocked") { const b = o.accept ? await o.accept() : null; if (over) return; if (b?.ok === true) return end("done", { verified: true, claimed: "blocked" }); if (tr.challenges >= (o.challenges ?? 2) || (o.budget && tr.requests >= o.budget)) return end("blocked"); tr.challenges++;
        await send(`You reported blocked: "${String(finish.summary).slice(0, 600)}". Challenge ${tr.challenges}: a failing check, unfinished work, or a large or repetitive change is NOT a blocker while you have tools and budget (${o.budget ? o.budget - tr.requests : "some"} requests left). If you can make progress, continue now and finish with status=done only once verified. If the requirements genuinely contradict each other or access is missing, call finish status=blocked again and quote the two conflicting facts.`); continue; }
      if (!o.accept) return end("done", { verified: false });
      let a = await o.accept(); if (over) return; if (a.ok === null) { a = await o.accept(); if (over) return; }
      if (a.ok === null) return end("unverified", { why: a.out.slice(-200) });
      if (a.ok) return end("done", { verified: true });
      if (tr.repairs >= (o.repairs ?? 2)) return end("failed", { why: "acceptance: " + a.out.slice(-300) });
      tr.repairs++; await send(`Your finish was REJECTED: the independent acceptance check failed.\n\n${a.out.slice(-4000)}\n\nFix the cause, then call finish again. If it cannot be satisfied, finish with status=blocked.`);
    }
  });
}
